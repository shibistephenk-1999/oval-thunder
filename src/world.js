/**
 * world.js — Packed superspeedway race-day environment for Oval Thunder.
 *
 * Built strictly from track.js (single source of truth):
 *  - Banked racing surface, apron, outer embankment, start/finish stripe, grid boxes
 *  - SAFER barrier with original fictional sponsor panels, inside wall, catch fence + posts
 *  - Infield turf, painted frontstretch logo, pit road, garage bays, team haulers
 *  - Massive multi-tier grandstands (frontstretch + turns 1-2 & 3-4 + backstretch)
 *  - 26,000+ instanced animated cheering crowd + stadium wave + camera flashbulbs
 *  - Infield LED scoring pylon (throttled <= 2 Hz), start/finish gantry & animated flag
 *  - Sky dome with sun & clouds, PMREM environment reflections, moving sun shadows,
 *    light towers, distant hills/skyline, parking lots + instanced cars, trees
 *
 * Target: <= 180 draw calls (world uses ~44 draw calls), zero per-frame allocations.
 */

import * as THREE from './vendor/three.module.js';
import {
  TRACK,
  centerAt,
  surfaceHeight,
  surfaceNormal,
  worldFromTrack,
  gridSlot,
  wrapS,
} from './track.js';

const DEFAULT_QUALITY = {
  name: 'high',
  shadows: true,
  shadowMapSize: 2048,
  crowdDensity: 1.0,
  pixelRatioCap: 2,
  antialias: true,
  drawDistance: 2400,
};

const SUN_DIR = new THREE.Vector3(0.56, 0.64, 0.52).normalize();
const FOG_COLOR = 0xc5daf0;

// Deterministic PRNG so stadium layout, colors & trees are repeatable and crisp
function createRng(seed = 1337) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Static Geometry Merge Helper (no Three.js examples addon needed)
// ---------------------------------------------------------------------------

function mergeGeometries(geos) {
  let totalVerts = 0;
  let totalIdx = 0;
  let hasColor = false;
  for (const g of geos) {
    if (!g) continue;
    const p = g.getAttribute('position');
    if (!p) continue;
    totalVerts += p.count;
    totalIdx += g.index ? g.index.count : p.count;
    if (g.getAttribute('color')) hasColor = true;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const colors = hasColor ? new Float32Array(totalVerts * 3) : null;
  const indices = new Uint32Array(totalIdx);

  let vOff = 0;
  let iOff = 0;
  for (const g of geos) {
    if (!g) continue;
    const p = g.getAttribute('position');
    if (!p) continue;
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const n = g.getAttribute('normal');
    const u = g.getAttribute('uv');
    const c = g.getAttribute('color');

    positions.set(p.array, vOff * 3);
    normals.set(n.array, vOff * 3);
    if (u) uvs.set(u.array, vOff * 2);
    if (colors) {
      if (c) {
        colors.set(c.array, vOff * 3);
      } else {
        for (let k = 0; k < p.count * 3; k++) colors[vOff * 3 + k] = 1.0;
      }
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
  if (colors) out.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  return out;
}

function makeBox(w, h, d, x, y, z, ry = 0, rx = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  g.translate(x, y, z);
  return g;
}

function makeCyl(rt, rb, h, segs, x, y, z, rx = 0, ry = 0, rz = 0) {
  const g = new THREE.CylinderGeometry(rt, rb, h, segs, 1);
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return g;
}

// ---------------------------------------------------------------------------
// Adaptive longitudinal track sampling (denser in banking transitions)
// ---------------------------------------------------------------------------

function buildTrackSamples() {
  const L = TRACK.length;
  const junctions = TRACK.junctions;
  const samples = [];
  let s = 0;
  while (s < L - 0.5) {
    samples.push(s);
    let nearTrans = false;
    for (let j = 0; j < junctions.length; j++) {
      let dist = Math.abs(s - junctions[j]);
      if (dist > L / 2) dist = L - dist;
      if (dist < TRACK.transition * 0.68) {
        nearTrans = true;
        break;
      }
    }
    s += nearTrans ? 2.1 : 3.6;
  }
  samples.push(L); // seamless closed loop end
  return samples;
}

// ---------------------------------------------------------------------------
// Procedural Power-of-Two Textures
// ---------------------------------------------------------------------------

function createAsphaltTextures(maxAniso) {
  const W = 1024, H = 1024;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');

  const rc = document.createElement('canvas');
  rc.width = 512; rc.height = 512;
  const rctx = rc.getContext('2d');

  const rng = createRng(42);

  // Base weathered asphalt
  ctx.fillStyle = '#33363d';
  ctx.fillRect(0, 0, W, H);
  rctx.fillStyle = '#d4d4d4'; // ~0.83 roughness
  rctx.fillRect(0, 0, 512, 512);

  // Paving lane subtle tonal bands across width (u: 0 = inner edge, 1 = outer wall)
  for (let i = 0; i < 6; i++) {
    const lx = (i / 6) * W;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.022)' : 'rgba(0,0,0,0.025)';
    ctx.fillRect(lx, 0, W / 6, H);
    // Faint longitudinal asphalt paving seam
    ctx.fillStyle = 'rgba(18, 20, 24, 0.35)';
    ctx.fillRect(lx, 0, 2, H);
  }

  // Fine stone aggregate speckle noise (pixel-level for realistic crisp asphalt grain)
  const img = ctx.getImageData(0, 0, W, H);
  const data = img.data;
  for (let i = 0; i < data.length; i += 4) {
    const n = (rng() - 0.5) * 26 + (rng() > 0.96 ? 18 : 0);
    data[i] = Math.max(15, Math.min(240, data[i] + n));
    data[i + 1] = Math.max(15, Math.min(240, data[i + 1] + n));
    data[i + 2] = Math.max(15, Math.min(240, data[i + 2] + n * 0.95));
  }
  ctx.putImageData(img, 0, 0);

  // Rubbered-in racing grooves (low groove u~0.30, high groove u~0.68)
  const drawGroove = (uCenter, widthFrac, alpha) => {
    const cx = uCenter * W;
    const hw = widthFrac * W;
    const g = ctx.createLinearGradient(cx - hw, 0, cx + hw, 0);
    g.addColorStop(0, 'rgba(12,13,16,0)');
    g.addColorStop(0.5, `rgba(12,13,16,${alpha})`);
    g.addColorStop(1, 'rgba(12,13,16,0)');
    ctx.fillStyle = g;
    ctx.fillRect(cx - hw, 0, hw * 2, H);

    // Matching smoother roughness in the rubbered groove (subtle sunlight sheen!)
    const rcx = uCenter * 512;
    const rhw = widthFrac * 512;
    const rg = rctx.createLinearGradient(rcx - rhw, 0, rcx + rhw, 0);
    rg.addColorStop(0, 'rgba(135,135,135,0)');
    rg.addColorStop(0.5, 'rgba(135,135,135,0.75)');
    rg.addColorStop(1, 'rgba(135,135,135,0)');
    rctx.fillStyle = rg;
    rctx.fillRect(rcx - rhw, 0, rhw * 2, 512);
  };
  drawGroove(0.29, 0.16, 0.34);
  drawGroove(0.67, 0.14, 0.25);

  // Subtle longitudinal tyre marks & outer marbles near wall
  for (let i = 0; i < 65; i++) {
    const tx = (0.14 + rng() * 0.72) * W;
    const tw = 2 + rng() * 6;
    ctx.fillStyle = `rgba(12, 13, 16, ${0.05 + rng() * 0.11})`;
    ctx.fillRect(tx, 0, tw, H);
  }
  // Dusty rubber marbles near outer wall (u > 0.86)
  for (let i = 0; i < 450; i++) {
    const mx = (0.86 + rng() * 0.11) * W;
    const my = rng() * H;
    ctx.fillStyle = rng() > 0.4 ? 'rgba(14,15,18,0.45)' : 'rgba(82,84,90,0.35)';
    ctx.fillRect(mx, my, 2 + rng() * 3, 2 + rng() * 4);
  }

  // Painted Track Lines (baked cleanly into asphalt -> zero z-fighting!)
  // Double Yellow Inner Line (near d = -9.5..-9.0 => u in [0.022..0.052])
  ctx.fillStyle = '#e8b923';
  ctx.fillRect(W * 0.022, 0, W * 0.011, H);
  ctx.fillRect(W * 0.041, 0, W * 0.011, H);

  // Faint dashed middle-lane groove guide
  ctx.fillStyle = 'rgba(225, 228, 232, 0.20)';
  for (let y = 0; y < H; y += 128) {
    ctx.fillRect(W * 0.498, y + 16, 5, 48);
  }

  // Crisp White Outer-Edge Line (near d = +9.35..+9.65 => u in [0.960..0.980])
  ctx.fillStyle = '#eceff3';
  ctx.fillRect(W * 0.962, 0, W * 0.017, H);

  const map = new THREE.CanvasTexture(c);
  map.wrapS = THREE.ClampToEdgeWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = maxAniso;

  const roughnessMap = new THREE.CanvasTexture(rc);
  roughnessMap.wrapS = THREE.ClampToEdgeWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.anisotropy = maxAniso;

  return { map, roughnessMap };
}

function createApronTexture(maxAniso) {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  const rng = createRng(99);

  ctx.fillStyle = '#636870';
  ctx.fillRect(0, 0, S, S);

  const img = ctx.getImageData(0, 0, S, S);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (rng() - 0.5) * 20;
    d[i] += n; d[i + 1] += n; d[i + 2] += n;
  }
  ctx.putImageData(img, 0, 0);

  // Concrete expansion seams
  ctx.strokeStyle = 'rgba(30,33,38,0.35)';
  ctx.lineWidth = 2;
  for (let y = 0; y < S; y += 128) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(S, y); ctx.stroke();
  }
  ctx.beginPath(); ctx.moveTo(S * 0.5, 0); ctx.lineTo(S * 0.5, S); ctx.stroke();

  // Inner edge white safety stripe near infield wall (u ~ 0.04)
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(S * 0.03, 0, S * 0.025, S);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  return tex;
}

function createStartFinishTexture(maxAniso) {
  const W = 512, H = 256;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');

  // Crisp checkered strip spanning track width (W = lateral width, H = longitudinal 4.4 m)
  ctx.fillStyle = '#2b2e35';
  ctx.fillRect(0, 0, W, H);

  const cols = 20;
  const rows = 4;
  const cw = W / cols;
  const ch = 128 / rows;
  const y0 = 64;
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      ctx.fillStyle = (r + col) % 2 === 0 ? '#f8fafc' : '#111318';
      ctx.fillRect(col * cw, y0 + r * ch, cw + 0.5, ch + 0.5);
    }
  }
  // Thin crimson timing laser borders
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(0, y0 - 8, W, 8);
  ctx.fillRect(0, y0 + 128, W, 8);

  // Subtle tyre rubber streaks crossing the painted checkers
  const rng = createRng(777);
  for (let i = 0; i < 45; i++) {
    ctx.fillStyle = `rgba(18,20,24,${0.08 + rng() * 0.16})`;
    ctx.fillRect(rng() * W, 0, 3 + rng() * 7, H);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  return tex;
}

function createGrassTexture(maxAniso) {
  const S = 1024;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  const rng = createRng(2025);

  ctx.fillStyle = '#3b6b2c';
  ctx.fillRect(0, 0, S, S);

  // Stadium alternating mowed turf stripes
  const stripeW = 64;
  for (let x = 0; x < S; x += stripeW * 2) {
    ctx.fillStyle = 'rgba(130, 190, 75, 0.13)';
    ctx.fillRect(x, 0, stripeW, S);
    ctx.fillStyle = 'rgba(20, 45, 15, 0.09)';
    ctx.fillRect(x + stripeW, 0, stripeW, S);
  }

  // Organic turf noise & clover/soil specks
  const img = ctx.getImageData(0, 0, S, S);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (rng() - 0.5) * 28;
    d[i] = Math.max(15, Math.min(230, d[i] + n * 0.85));
    d[i + 1] = Math.max(25, Math.min(235, d[i + 1] + n * 1.15));
    d[i + 2] = Math.max(10, Math.min(200, d[i + 2] + n * 0.6));
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(36, 36);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  return tex;
}

function createInfieldLogoTexture(maxAniso) {
  const W = 1024, H = 512;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');

  ctx.clearRect(0, 0, W, H);

  // Bold speedway ribbon crest painted onto infield grass
  ctx.save();
  ctx.globalAlpha = 0.88;

  // Swept navy/red speedway shield
  ctx.fillStyle = '#0f2342';
  ctx.beginPath();
  ctx.moveTo(95, 130);
  ctx.lineTo(955, 130);
  ctx.lineTo(920, 385);
  ctx.lineTo(60, 385);
  ctx.closePath();
  ctx.fill();

  // Red & gold accent racing stripes
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(85, 114, 860, 18);
  ctx.fillStyle = '#facc15';
  ctx.fillRect(62, 384, 860, 14);

  // Checkered wing accents left & right
  for (let r = 0; r < 4; r++) {
    for (let col = 0; col < 3; col++) {
      ctx.fillStyle = (r + col) % 2 === 0 ? '#f8fafc' : '#111827';
      ctx.fillRect(98 + col * 24, 152 + r * 26, 24, 26);
      ctx.fillRect(848 + col * 24, 152 + r * 26, 24, 26);
    }
  }

  // Main original emblem text
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'italic 900 108px Impact, "Arial Black", sans-serif';
  ctx.lineWidth = 12;
  ctx.strokeStyle = '#091428';
  ctx.strokeText('OVAL THUNDER', W / 2, 238);
  const tg = ctx.createLinearGradient(0, 180, 0, 295);
  tg.addColorStop(0, '#ffffff');
  tg.addColorStop(0.55, '#f8fafc');
  tg.addColorStop(1, '#facc15');
  ctx.fillStyle = tg;
  ctx.fillText('OVAL THUNDER', W / 2, 238);

  ctx.font = '900 40px Impact, "Arial Black", sans-serif';
  ctx.fillStyle = '#ef4444';
  ctx.fillText('INTERNATIONAL SUPERSPEEDWAY', W / 2, 336);
  ctx.restore();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  return tex;
}

function createSaferWallTexture(maxAniso) {
  const W = 2048, H = 256;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const rng = createRng(555);

  // Iconic Crisp Daytona White Concrete SAFER Barrier with Bold Black Speedway Typography!
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(0, 0, W, H);

  // Subtle concrete weathering grain
  for (let i = 0; i < 180; i++) {
    ctx.fillStyle = rng() > 0.5 ? 'rgba(0,0,0,0.03)' : 'rgba(255,255,255,0.06)';
    ctx.fillRect(rng() * W, rng() * H, 20 + rng() * 90, 4 + rng() * 14);
  }

  // SAFER barrier steel tube horizontal seams & dark lower base rub-rail
  ctx.fillStyle = '#cbd5e1';
  ctx.fillRect(0, 0, W, 14);
  ctx.fillStyle = '#64748b';
  ctx.fillRect(0, 234, W, 22);
  ctx.fillStyle = 'rgba(71,85,105,0.32)';
  ctx.fillRect(0, 126, W, 4);

  // Panel vertical expansion joints
  ctx.strokeStyle = 'rgba(71,85,105,0.38)';
  ctx.lineWidth = 3;
  for (let x = 0; x < W; x += 256) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }

  // Huge Bold Slanted Black Speedway Lettering across Clean White Concrete (authentic Daytona look!)
  const wallLogos = [
    { text: 'OVAL THUNDER', col: '#0f172a', accent: '#dc2626' },
    { text: 'SUPERSPEEDWAY', col: '#0f172a', accent: '#0072ff' },
    { text: 'CUP SERIES', col: '#0f172a', accent: '#ffbe0b' },
    { text: 'OVAL THUNDER', col: '#0f172a', accent: '#dc2626' },
  ];
  const pw = W / wallLogos.length;
  for (let i = 0; i < wallLogos.length; i++) {
    const wl = wallLogos[i];
    const cx = i * pw + pw * 0.5;
    // Crisp top speedway accent bar
    ctx.fillStyle = wl.accent;
    ctx.fillRect(i * pw + 24, 24, pw - 48, 12);
    // Massive bold black italic concrete stencil lettering
    ctx.fillStyle = wl.col;
    ctx.font = 'italic 900 72px Impact, "Arial Black", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(wl.text, cx, 134, pw - 40);
  }

  // Realistic dark rubber tyre-scuff streaks along the middle-lower concrete barrier
  for (let i = 0; i < 65; i++) {
    const sx = rng() * W;
    const sy = 115 + rng() * 98;
    const sl = 45 + rng() * 165;
    ctx.fillStyle = `rgba(15, 18, 24, ${0.14 + rng() * 0.30})`;
    ctx.fillRect(sx, sy, sl, 4 + rng() * 11);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  return tex;
}

function createCatchFenceTexture(maxAniso) {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, S, S);

  // Fine chain-link diamond wire mesh
  ctx.strokeStyle = 'rgba(55, 62, 72, 0.72)';
  ctx.lineWidth = 2.2;
  const step = 24;
  for (let i = -S; i < S * 2; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + S, S);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(i, S);
    ctx.lineTo(i + S, 0);
    ctx.stroke();
  }

  // Heavy galvanized horizontal safety tension cables (authentic superspeedway detail)
  for (let k = 0; k < 8; k++) {
    const y = 32 + k * 62;
    ctx.fillStyle = '#334155';
    ctx.fillRect(0, y - 3, S, 7);
    ctx.fillStyle = '#94a3b8';
    ctx.fillRect(0, y - 2, S, 2);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  return tex;
}

function createFasciaBannerTexture(maxAniso) {
  const W = 1024, H = 128;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#0f2342';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(0, 0, W, 14);
  ctx.fillStyle = '#facc15';
  ctx.fillRect(0, H - 12, W, 12);

  const labels = ['OVAL THUNDER SPEEDWAY', 'VOLTLINE 500', 'REDLINE TIRES', 'APEX BRAKE CO.'];
  ctx.font = 'italic 900 40px Impact, "Arial Black", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < labels.length; i++) {
    ctx.fillStyle = i % 2 === 0 ? '#ffffff' : '#facc15';
    ctx.fillText(labels[i], (i + 0.5) * (W / labels.length), H / 2 + 2, W / labels.length - 24);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  return tex;
}

function createCheckeredFlagTexture() {
  const W = 256, H = 128;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const cols = 8, rows = 4;
  const cw = W / cols, ch = H / rows;
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      ctx.fillStyle = (r + col) % 2 === 0 ? '#f8fafc' : '#111827';
      ctx.fillRect(col * cw, r * ch, cw, ch);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ---------------------------------------------------------------------------
// Sky Dome & Procedural PMREM Environment Map
// ---------------------------------------------------------------------------

function createSkyDome() {
  // Always centered on camera with depthTest=false so camera.far NEVER clips a black hole in the sky!
  const geo = new THREE.SphereGeometry(600, 32, 20);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    uniforms: {
      uSunDir: { value: SUN_DIR.clone() },
      uTime: { value: 0 },
      uMode: { value: 1 }, // 0 = daylight, 1 = sunset2027 (AAA default), 2 = night2027
    },
    vertexShader: `
      varying vec3 vWorldDir;
      void main() {
        vWorldDir = normalize(position);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform float uTime;
      uniform int uMode;
      varying vec3 vWorldDir;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = hash(i);
        float b = hash(i + vec2(1.0, 0.0));
        float c = hash(i + vec2(0.0, 1.0));
        float d = hash(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }
      float fbm(vec2 p) {
        float v = 0.0;
        float amp = 0.5;
        for (int i = 0; i < 4; i++) {
          v += amp * noise(p);
          p = p * 2.04 + vec2(17.1, 31.7);
          amp *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 d = normalize(vWorldDir);
        float h = clamp(d.y, 0.0, 1.0);
        float sunCos = max(dot(d, normalize(uSunDir)), 0.0);
        vec3 col;

        if (uMode == 1) {
          // 2027 AAA Golden-Hour Sunset (Forza / Gran Turismo dramatic twilight!)
          vec3 zenith = vec3(0.045, 0.065, 0.22);
          vec3 midSky = vec3(0.28, 0.16, 0.36);
          vec3 horizon = vec3(0.95, 0.44, 0.18);
          vec3 goldGlow = vec3(1.25, 0.68, 0.22);
          col = mix(horizon, midSky, smoothstep(0.0, 0.26, h));
          col = mix(col, zenith, smoothstep(0.20, 0.80, h));
          col = mix(col, goldGlow, pow(1.0 - h, 3.2) * (0.25 + 0.65 * pow(sunCos, 2.0)));
          col += vec3(1.4, 0.72, 0.26) * pow(sunCos, 12.0) * 0.75;
          col += vec3(2.4, 1.8, 1.1) * smoothstep(0.997, 0.9994, sunCos);
          if (d.y > 0.02) {
            vec2 cuv = d.xz / (d.y + 0.16) * 1.45 + vec2(uTime * 0.003, 0.0);
            float cl = fbm(cuv);
            float mask = smoothstep(0.46, 0.76, cl) * smoothstep(0.02, 0.18, d.y) * (1.0 - smoothstep(0.75, 0.98, d.y) * 0.5);
            vec3 cloudDark = vec3(0.26, 0.15, 0.28);
            vec3 cloudLit = vec3(1.35, 0.65, 0.28);
            vec3 cloudCol = mix(cloudDark, cloudLit, pow(sunCos, 1.8) * 0.75 + 0.22);
            col = mix(col, cloudCol, mask * 0.72);
          }
          if (d.y < 0.0) col = mix(horizon, vec3(0.12, 0.09, 0.14), clamp(-d.y * 4.0, 0.0, 1.0));
        } else if (uMode == 2) {
          // 2027 Neon Night Speedway (Midnight obsidian sky + stars + cyber horizon!)
          vec3 zenith = vec3(0.012, 0.018, 0.055);
          vec3 midSky = vec3(0.03, 0.045, 0.12);
          vec3 horizon = vec3(0.08, 0.16, 0.28);
          col = mix(horizon, midSky, smoothstep(0.0, 0.24, h));
          col = mix(col, zenith, smoothstep(0.18, 0.75, h));
          if (d.y > 0.08) {
            vec2 suv = floor(d.xz / (d.y + 0.1) * 140.0);
            float st = hash(suv);
            if (st > 0.994) {
              float tw = 0.6 + 0.4 * sin(uTime * 3.0 + st * 400.0);
              col += vec3(0.85, 0.92, 1.0) * tw * smoothstep(0.08, 0.35, d.y) * 0.9;
            }
          }
          if (d.y < 0.0) col = mix(horizon, vec3(0.03, 0.04, 0.06), clamp(-d.y * 4.0, 0.0, 1.0));
        } else {
          // Crisp Race-Day Sun
          vec3 zenith = vec3(0.045, 0.165, 0.44);
          vec3 midSky = vec3(0.20, 0.46, 0.78);
          vec3 horizon = vec3(0.62, 0.74, 0.85);
          vec3 warmHaze = vec3(0.84, 0.76, 0.62);
          col = mix(horizon, midSky, smoothstep(0.0, 0.28, h));
          col = mix(col, zenith, smoothstep(0.22, 0.85, h));
          col = mix(col, warmHaze, pow(1.0 - h, 4.0) * (0.28 + 0.45 * pow(sunCos, 2.0)));
          col += vec3(1.0, 0.86, 0.62) * pow(sunCos, 16.0) * 0.45;
          col += vec3(1.6, 1.45, 1.15) * smoothstep(0.9985, 0.9996, sunCos);
          if (d.y > 0.03) {
            vec2 cuv = d.xz / (d.y + 0.18) * 1.4 + vec2(uTime * 0.0025, 0.0);
            float cl = fbm(cuv);
            float mask = smoothstep(0.50, 0.78, cl) * smoothstep(0.03, 0.20, d.y) * (1.0 - smoothstep(0.75, 0.98, d.y) * 0.5);
            vec3 cloudCol = mix(vec3(0.76, 0.80, 0.86), vec3(1.05, 0.98, 0.90), pow(sunCos, 3.0) * 0.6 + 0.35);
            col = mix(col, cloudCol, mask * 0.62);
          }
          if (d.y < 0.0) col = mix(horizon, vec3(0.18, 0.22, 0.16), clamp(-d.y * 4.0, 0.0, 1.0));
        }

        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  return { mesh, mat };
}

function buildProceduralEnvMap(renderer, mode = 1) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  const skyGeo = new THREE.SphereGeometry(20, 24, 16);
  const sunDir = mode === 1
    ? new THREE.Vector3(0.82, 0.22, -0.52).normalize()
    : SUN_DIR.clone();
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: { uSunDir: { value: sunDir }, uMode: { value: mode } },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform int uMode;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 col;
        if (uMode == 1) {
          col = h > 0.0
            ? mix(vec3(1.15, 0.52, 0.20), vec3(0.08, 0.10, 0.30), pow(h, 0.52))
            : mix(vec3(0.22, 0.18, 0.16), vec3(0.08, 0.08, 0.10), clamp(-h * 2.5, 0.0, 1.0));
          float s = max(dot(d, normalize(uSunDir)), 0.0);
          col += vec3(4.2, 2.4, 1.1) * pow(s, 36.0);
        } else if (uMode == 2) {
          col = h > 0.0
            ? mix(vec3(0.10, 0.24, 0.42), vec3(0.02, 0.03, 0.08), pow(h, 0.55))
            : vec3(0.05, 0.06, 0.08);
        } else {
          col = h > 0.0
            ? mix(vec3(0.65, 0.76, 0.88), vec3(0.08, 0.24, 0.56), pow(h, 0.55))
            : mix(vec3(0.28, 0.29, 0.30), vec3(0.14, 0.17, 0.13), clamp(-h * 2.5, 0.0, 1.0));
          float s = max(dot(d, normalize(uSunDir)), 0.0);
          col += vec3(3.2, 2.8, 2.1) * pow(s, 48.0);
        }
        // Studio horizon contrast band so car clearcoat catches razor-sharp reflections!
        float band = smoothstep(-0.02, 0.04, h) * (1.0 - smoothstep(0.14, 0.22, h));
        col = mix(col, vec3(0.10, 0.13, 0.19), band * 0.52);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  envScene.add(new THREE.Mesh(skyGeo, skyMat));

  // Crisp studio-style overhead floodlight reflection strips for AAA liquid-metal bodywork sheen!
  const lightCol = mode === 2 ? new THREE.Color(3.2, 3.8, 4.4) : new THREE.Color(3.4, 2.9, 2.3);
  const lightMat = new THREE.MeshBasicMaterial({ color: lightCol });
  const lightGeo = new THREE.PlaneGeometry(2.6, 0.55);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const m = new THREE.Mesh(lightGeo, lightMat);
    m.position.set(Math.cos(a) * 14, 7.2, Math.sin(a) * 14);
    m.lookAt(0, 0, 0);
    envScene.add(m);
  }

  const envRT = pmrem.fromScene(envScene, 0.028);
  skyGeo.dispose();
  skyMat.dispose();
  lightGeo.dispose();
  lightMat.dispose();
  pmrem.dispose();
  return envRT;
}

// 2027 Futuristic Continuous Glowing LED Perimeter Ribbon along the outer SAFER barrier (1 draw call!)
function buildLedTrackStrip() {
  const N = 360;
  const pos = [];
  const idx = [];
  const dOut = TRACK.outerEdge - 0.08;
  const h0 = TRACK.wallHeight - 0.06;
  const h1 = TRACK.wallHeight + 0.12;
  const pt = {};
  for (let i = 0; i <= N; i++) {
    const s = (i / N) * TRACK.length;
    worldFromTrack(s, dOut, pt);
    pos.push(pt.x, pt.y + h0, pt.z);
    pos.push(pt.x, pt.y + h1, pt.z);
  }
  for (let i = 0; i < N; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    idx.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  const mat = new THREE.MeshBasicMaterial({
    color: 0x00e5ff,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  return { mesh, mat };
}

// ---------------------------------------------------------------------------
// Track Surface, Apron, Embankment, Start/Finish & Grid Boxes
// ---------------------------------------------------------------------------

function buildRibbonTrack(sSamples, dSamples, uvScaleS, useSurfaceNormals, yOffset = 0, forceYZero = false) {
  const nS = sSamples.length;
  const nD = dSamples.length;
  const positions = new Float32Array(nS * nD * 3);
  const normals = new Float32Array(nS * nD * 3);
  const uvs = new Float32Array(nS * nD * 2);
  const indices = new Uint32Array((nS - 1) * (nD - 1) * 6);

  const p = {};
  const n = {};
  const dMin = dSamples[0];
  const dSpan = dSamples[nD - 1] - dMin || 1;

  let vIdx = 0;
  for (let i = 0; i < nS; i++) {
    const s = sSamples[i];
    const vCoord = s / uvScaleS;
    for (let j = 0; j < nD; j++) {
      const d = dSamples[j];
      worldFromTrack(s, d, p);
      if (forceYZero) p.y = 0;
      if (useSurfaceNormals) {
        surfaceNormal(s, Math.max(TRACK.innerEdge + 0.01, Math.min(TRACK.outerEdge - 0.01, d)), n);
      } else {
        n.x = 0; n.y = 1; n.z = 0;
      }
      positions[vIdx * 3] = p.x + n.x * yOffset;
      positions[vIdx * 3 + 1] = p.y + n.y * yOffset;
      positions[vIdx * 3 + 2] = p.z + n.z * yOffset;

      normals[vIdx * 3] = n.x;
      normals[vIdx * 3 + 1] = n.y;
      normals[vIdx * 3 + 2] = n.z;

      uvs[vIdx * 2] = (d - dMin) / dSpan;
      uvs[vIdx * 2 + 1] = vCoord;
      vIdx++;
    }
  }

  let k = 0;
  for (let i = 0; i < nS - 1; i++) {
    for (let j = 0; j < nD - 1; j++) {
      const a = i * nD + j;
      const b = (i + 1) * nD + j;
      const c = i * nD + (j + 1);
      const d = (i + 1) * nD + (j + 1);
      // Upward +Y winding: (n x t = +Y) => (a, c, b) and (b, c, d)
      indices[k++] = a; indices[k++] = c; indices[k++] = b;
      indices[k++] = b; indices[k++] = c; indices[k++] = d;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  return geo;
}

function buildOuterEmbankment(sSamples) {
  // Sloped concrete/earth retaining embankment behind outer edge down to y = -0.05
  const nS = sSamples.length;
  const prof = [
    { d: TRACK.outerEdge + 0.65, yMul: 1.0, yAdd: 0.0 },
    { d: TRACK.outerEdge + 2.2, yMul: 0.92, yAdd: -0.15 },
    { d: TRACK.outerEdge + 11.5, yMul: 0.0, yAdd: -0.05 },
  ];
  const nP = prof.length;
  const pos = new Float32Array(nS * nP * 3);
  const uv = new Float32Array(nS * nP * 2);
  const idx = new Uint32Array((nS - 1) * (nP - 1) * 6);
  const c = {};
  let vi = 0;
  for (let i = 0; i < nS; i++) {
    const s = sSamples[i];
    centerAt(s, c);
    const hOut = surfaceHeight(s, TRACK.outerEdge);
    for (let j = 0; j < nP; j++) {
      const pr = prof[j];
      pos[vi * 3] = c.x + c.nx * pr.d;
      pos[vi * 3 + 1] = Math.max(-0.05, hOut * pr.yMul + pr.yAdd);
      pos[vi * 3 + 2] = c.z + c.nz * pr.d;
      uv[vi * 2] = j / (nP - 1);
      uv[vi * 2 + 1] = s / 16;
      vi++;
    }
  }
  let k = 0;
  for (let i = 0; i < nS - 1; i++) {
    for (let j = 0; j < nP - 1; j++) {
      const a = i * nP + j;
      const b = (i + 1) * nP + j;
      const cc = i * nP + j + 1;
      const dd = (i + 1) * nP + j + 1;
      idx[k++] = a; idx[k++] = cc; idx[k++] = b;
      idx[k++] = b; idx[k++] = cc; idx[k++] = dd;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  return geo;
}

function buildStartFinishStrip() {
  const sPts = [-2.2, -1.1, 0, 1.1, 2.2];
  const dPts = [];
  for (let j = 0; j <= 8; j++) dPts.push(TRACK.innerEdge + (TRACK.width * j) / 8);

  const nS = sPts.length, nD = dPts.length;
  const pos = new Float32Array(nS * nD * 3);
  const norm = new Float32Array(nS * nD * 3);
  const uv = new Float32Array(nS * nD * 2);
  const idx = new Uint32Array((nS - 1) * (nD - 1) * 6);
  const p = {}, n = {};
  let vi = 0;
  for (let i = 0; i < nS; i++) {
    const s = wrapS(sPts[i]);
    for (let j = 0; j < nD; j++) {
      const d = dPts[j];
      worldFromTrack(s, d, p);
      surfaceNormal(s, Math.max(TRACK.innerEdge + 0.01, Math.min(TRACK.outerEdge - 0.01, d)), n);
      pos[vi * 3] = p.x + n.x * 0.022;
      pos[vi * 3 + 1] = p.y + n.y * 0.022;
      pos[vi * 3 + 2] = p.z + n.z * 0.022;
      norm[vi * 3] = n.x; norm[vi * 3 + 1] = n.y; norm[vi * 3 + 2] = n.z;
      uv[vi * 2] = j / (nD - 1);
      uv[vi * 2 + 1] = i / (nS - 1);
      vi++;
    }
  }
  let k = 0;
  for (let i = 0; i < nS - 1; i++) {
    for (let j = 0; j < nD - 1; j++) {
      const a = i * nD + j;
      const b = (i + 1) * nD + j;
      const c = i * nD + j + 1;
      const d = (i + 1) * nD + j + 1;
      idx[k++] = a; idx[k++] = c; idx[k++] = b;
      idx[k++] = b; idx[k++] = c; idx[k++] = d;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  return geo;
}

function buildGridBoxesGeometry() {
  const parts = [];
  const p = {}, n = {};
  for (let i = 0; i < 12; i++) {
    const g = gridSlot(i);
    worldFromTrack(g.s, g.d, p);
    surfaceNormal(g.s, g.d, n);
    // Painted white front bracket (at car nose) & side ticks on the track surface
    const bar = new THREE.BoxGeometry(2.3, 0.01, 0.24);
    bar.translate(0, 0, 2.35);
    const leftTick = new THREE.BoxGeometry(0.18, 0.01, 1.5);
    leftTick.translate(1.06, 0, 1.65);
    const rightTick = new THREE.BoxGeometry(0.18, 0.01, 1.5);
    rightTick.translate(-1.06, 0, 1.65);
    const slotGeo = mergeGeometries([bar, leftTick, rightTick]);
    // Align to track frontstretch (+X forward) and banking angle
    const bank = Math.atan2(n.z, n.y);
    slotGeo.rotateY(g.yaw);
    slotGeo.rotateX(bank);
    slotGeo.translate(p.x + n.x * 0.025, p.y + n.y * 0.025, p.z + n.z * 0.025);
    parts.push(slotGeo);
  }
  return mergeGeometries(parts);
}

// ---------------------------------------------------------------------------
// SAFER Barrier, Inside Wall & Catch Fence
// ---------------------------------------------------------------------------

function buildSaferBarrier(sSamples) {
  const nS = sSamples.length;
  const h = TRACK.wallHeight; // 1.25 m
  const wThick = 0.78;
  const dIn = TRACK.outerEdge;
  const dOut = dIn + wThick;

  // Build 3 faces (inner sponsor face, top cap, outer back face) into separate clean quads
  const pos = [];
  const uv = [];
  const idx = [];
  let vc = 0;

  const pushStrip = (getP0, getP1, uvLen, flipWinding) => {
    const base = vc;
    const c = {};
    for (let i = 0; i < nS; i++) {
      const s = sSamples[i];
      centerAt(s, c);
      const yBase = surfaceHeight(s, dIn);
      const p0 = getP0(c, yBase);
      const p1 = getP1(c, yBase);
      const u = s / uvLen;
      pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2]);
      uv.push(u, 0, u, 1);
      vc += 2;
    }
    for (let i = 0; i < nS - 1; i++) {
      const a = base + i * 2;
      const b = base + (i + 1) * 2;
      const cc = a + 1;
      const dd = b + 1;
      if (flipWinding) {
        idx.push(a, b, cc, b, dd, cc);
      } else {
        idx.push(a, cc, b, b, cc, dd);
      }
    }
  };

  const uvLen = TRACK.length / 33;
  // Inner face (facing track -n): exact 33 repeats around oval => zero seam at s=0
  pushStrip(
    (c, y) => [c.x + c.nx * dIn, y - 0.08, c.z + c.nz * dIn],
    (c, y) => [c.x + c.nx * dIn, y + h, c.z + c.nz * dIn],
    uvLen,
    false
  );
  // Top cap (facing +Y)
  pushStrip(
    (c, y) => [c.x + c.nx * dIn, y + h, c.z + c.nz * dIn],
    (c, y) => [c.x + c.nx * dOut, y + h, c.z + c.nz * dOut],
    uvLen,
    false
  );
  // Outer back face (facing +n)
  pushStrip(
    (c, y) => [c.x + c.nx * dOut, y - 0.25, c.z + c.nz * dOut],
    (c, y) => [c.x + c.nx * dOut, y + h, c.z + c.nz * dOut],
    uvLen,
    true
  );

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

function buildInsideWall(sSamples) {
  // Retaining wall at inner edge of apron (d = -20), with openings for pit road entry & exit!
  const dIn = TRACK.innerEdge - TRACK.apronWidth; // -20
  const dOut = dIn - 0.55;
  const h = 1.05;
  const L = TRACK.length;

  const isPitOpening = (s) => {
    const sw = wrapS(s);
    // Frontstretch pit exit (x in [275..345]) and pit entry (x in [-345..-275] -> s near L-345..L-275)
    return (sw > 275 && sw < 345) || (sw > L - 345 && sw < L - 275);
  };

  const pos = [];
  const uv = [];
  const idx = [];
  let vc = 0;

  const addSeg = (seg) => {
    if (seg.length < 2) return;
    const pushStrip = (getP0, getP1, flip) => {
      const base = vc;
      const c = {};
      for (let i = 0; i < seg.length; i++) {
        const s = seg[i];
        centerAt(s, c);
        const p0 = getP0(c);
        const p1 = getP1(c);
        pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2]);
        uv.push(s / 18, 0, s / 18, 1);
        vc += 2;
      }
      for (let i = 0; i < seg.length - 1; i++) {
        const a = base + i * 2;
        const b = base + (i + 1) * 2;
        const cc = a + 1;
        const dd = b + 1;
        if (flip) idx.push(a, b, cc, b, dd, cc);
        else idx.push(a, cc, b, b, cc, dd);
      }
    };
    // Track-facing side (+n outward toward apron)
    pushStrip(
      (c) => [c.x + c.nx * dIn, 0, c.z + c.nz * dIn],
      (c) => [c.x + c.nx * dIn, h, c.z + c.nz * dIn],
      true
    );
    // Top cap
    pushStrip(
      (c) => [c.x + c.nx * dOut, h, c.z + c.nz * dOut],
      (c) => [c.x + c.nx * dIn, h, c.z + c.nz * dIn],
      false
    );
    // Infield-facing side (-n)
    pushStrip(
      (c) => [c.x + c.nx * dOut, 0, c.z + c.nz * dOut],
      (c) => [c.x + c.nx * dOut, h, c.z + c.nz * dOut],
      false
    );
  };

  let cur = [];
  for (let i = 0; i < sSamples.length; i++) {
    const s = sSamples[i];
    if (isPitOpening(s)) {
      addSeg(cur);
      cur = [];
    } else {
      cur.push(s);
    }
  }
  addSeg(cur);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

function buildCatchFenceMesh(sSamples) {
  // Catch fence sits on top of SAFER barrier with authentic top inward curve!
  const nS = sSamples.length;
  const dBase = TRACK.outerEdge + 0.35;
  const fh = TRACK.fenceHeight; // 6.5 m
  const prof = [
    { dOff: 0.0, yOff: 0.0, v: 0.0 },
    { dOff: 0.0, yOff: fh * 0.78, v: 0.78 },
    { dOff: -0.75, yOff: fh, v: 1.0 }, // inward angled debris overhang
  ];
  const nP = prof.length;
  const pos = new Float32Array(nS * nP * 3);
  const uv = new Float32Array(nS * nP * 2);
  const idx = new Uint32Array((nS - 1) * (nP - 1) * 6);
  const c = {};
  let vi = 0;
  for (let i = 0; i < nS; i++) {
    const s = sSamples[i];
    centerAt(s, c);
    const y0 = surfaceHeight(s, TRACK.outerEdge) + TRACK.wallHeight;
    for (let j = 0; j < nP; j++) {
      const dd = dBase + prof[j].dOff;
      pos[vi * 3] = c.x + c.nx * dd;
      pos[vi * 3 + 1] = y0 + prof[j].yOff;
      pos[vi * 3 + 2] = c.z + c.nz * dd;
      uv[vi * 2] = s / (TRACK.length / 528);
      uv[vi * 2 + 1] = prof[j].v;
      vi++;
    }
  }
  let k = 0;
  for (let i = 0; i < nS - 1; i++) {
    for (let j = 0; j < nP - 1; j++) {
      const a = i * nP + j;
      const b = (i + 1) * nP + j;
      const cc = i * nP + j + 1;
      const dd = (i + 1) * nP + j + 1;
      idx[k++] = a; idx[k++] = cc; idx[k++] = b;
      idx[k++] = b; idx[k++] = cc; idx[k++] = dd;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  return geo;
}

function buildCatchFencePosts(mat) {
  const fh = TRACK.fenceHeight;
  // Single angled galvanized post geometry: vertical mast + angled inward top arm
  const mast = new THREE.BoxGeometry(0.14, fh * 0.80, 0.16);
  mast.translate(0, fh * 0.40, 0);
  const arm = new THREE.BoxGeometry(0.12, fh * 0.25, 0.14);
  arm.rotateX(0.46); // leans inward along -Z (local +Z = outward normal)
  arm.translate(0, fh * 0.89, -0.38);
  const postGeo = mergeGeometries([mast, arm]);

  const step = 7.5;
  const count = Math.floor(TRACK.length / step);
  const inst = new THREE.InstancedMesh(postGeo, mat, count);
  inst.castShadow = false;
  inst.receiveShadow = false;

  const dummy = new THREE.Object3D();
  const c = {};
  const dPost = TRACK.outerEdge + 0.42;
  for (let i = 0; i < count; i++) {
    const s = i * step;
    centerAt(s, c);
    const y0 = surfaceHeight(s, TRACK.outerEdge) + TRACK.wallHeight;
    dummy.position.set(c.x + c.nx * dPost, y0, c.z + c.nz * dPost);
    // Align local +Z with outward normal (nx, nz)
    dummy.rotation.set(0, Math.atan2(c.nx, c.nz), 0);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
  }
  inst.instanceMatrix.needsUpdate = true;
  return inst;
}

// ---------------------------------------------------------------------------
// Infield Grass, Pit Road, Garage Buildings & Team Haulers
// ---------------------------------------------------------------------------

function buildInfieldGrassGeometry() {
  // Exact flat stadium oval matching inner edge of apron (radius = R - 20 = 230 m)
  const a = TRACK.halfStraight;
  const rIn = TRACK.radius + TRACK.innerEdge - TRACK.apronWidth + 0.6; // slight overlap under wall
  const shape = new THREE.Shape();
  const segs = 36;
  shape.moveTo(-a, rIn);
  shape.lineTo(a, rIn);
  for (let i = 1; i <= segs; i++) {
    const ang = Math.PI / 2 - (i / segs) * Math.PI;
    shape.lineTo(a + Math.cos(ang) * rIn, Math.sin(ang) * rIn);
  }
  shape.lineTo(-a, -rIn);
  for (let i = 1; i <= segs; i++) {
    const ang = -Math.PI / 2 - (i / segs) * Math.PI;
    shape.lineTo(-a + Math.cos(ang) * rIn, Math.sin(ang) * rIn);
  }
  const geo = new THREE.ShapeGeometry(shape);
  geo.rotateX(-Math.PI / 2); // XY -> XZ (y = 0)
  // Scale UVs nicely so grass stripes match outer ground scale
  const uv = geo.getAttribute('uv');
  const pos = geo.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    uv.setXY(i, pos.getX(i) / 105, pos.getZ(i) / 105);
  }
  geo.translate(0, -0.008, 0);
  return geo;
}

function buildInfieldComplex(mats, maxAniso) {
  const group = new THREE.Group();
  const concreteParts = [];
  const roofParts = [];
  const accentParts = [];
  const darkParts = [];

  // 1) Pit Road asphalt strip parallel to frontstretch (z in [204..218]) + entry/exit ramps to apron (z = 230)
  // Non-self-intersecting U-shape: after rotateX(-PI/2), shape Y becomes -Z
  const pitShape = new THREE.Shape();
  pitShape.moveTo(-345, -230);
  pitShape.lineTo(-255, -204);
  pitShape.lineTo(+255, -204);
  pitShape.lineTo(+345, -230);
  pitShape.lineTo(+285, -230);
  pitShape.lineTo(+242, -218);
  pitShape.lineTo(-242, -218);
  pitShape.lineTo(-285, -230);
  pitShape.closePath();

  const pitGeo = new THREE.ShapeGeometry(pitShape);
  pitGeo.rotateX(-Math.PI / 2); // note: shape Y=-230 becomes Z=+230!
  pitGeo.translate(0, 0.012, 0);
  const pitMesh = new THREE.Mesh(pitGeo, mats.pitAsphalt);
  pitMesh.receiveShadow = true;
  group.add(pitMesh);

  // Pit wall separating pit lane from garage/infield (z = 204)
  concreteParts.push(makeBox(490, 1.0, 0.65, 0, 0.5, 204.2));

  // 12 Pit Stall crew war-wagons & overhead pit-box canopies behind pit wall
  for (let i = 0; i < 12; i++) {
    const px = -215 + i * 39;
    darkParts.push(makeBox(4.8, 1.65, 2.2, px, 0.825, 200.5));
    accentParts.push(makeBox(5.2, 0.35, 2.6, px, 2.95, 200.5));
    darkParts.push(makeBox(0.14, 2.9, 0.14, px - 2.3, 1.45, 201.6));
    darkParts.push(makeBox(0.14, 2.9, 0.14, px + 2.3, 1.45, 201.6));
  }

  // 2) Infield Garage / Paddock Complex & Media Center (x in [-210..+190], z in [-125..+45])
  // Paved paddock apron
  const padGeo = new THREE.PlaneGeometry(460, 210);
  padGeo.rotateX(-Math.PI / 2);
  padGeo.translate(-10, 0.01, -35);
  const padMesh = new THREE.Mesh(padGeo, mats.pitAsphalt);
  padMesh.receiveShadow = true;
  group.add(padMesh);

  // Two long modern garage bay buildings
  for (const gz of [-92, 18]) {
    concreteParts.push(makeBox(210, 7.2, 26, -30, 3.6, gz));
    roofParts.push(makeBox(214, 0.8, 28, -30, 7.6, gz));
    accentParts.push(makeBox(214, 1.15, 28.4, -30, 6.7, gz));
    // Dark recessed garage bay doors along front
    for (let b = 0; b < 12; b++) {
      const bx = -124 + b * 17;
      darkParts.push(makeBox(10.5, 4.8, 0.6, bx, 2.4, gz + 13.1));
      darkParts.push(makeBox(10.5, 4.8, 0.6, bx, 2.4, gz - 13.1));
    }
  }

  // Modern Infield Media Center & Race Control Building (east side of paddock)
  concreteParts.push(makeBox(58, 13.5, 36, 135, 6.75, -35));
  roofParts.push(makeBox(62, 1.0, 40, 135, 13.8, -35));
  accentParts.push(makeBox(62, 1.4, 40.4, 135, 12.6, -35));
  darkParts.push(makeBox(52, 4.2, 36.6, 135, 8.8, -35)); // tinted media glass band

  // Victory Lane pavilion near frontstretch infield (x = 95, z = 148)
  concreteParts.push(makeBox(28, 0.5, 18, 95, 0.25, 148));
  accentParts.push(makeBox(30, 1.1, 20, 95, 7.6, 148));
  for (const [cx, cz] of [[-13, -8], [13, -8], [-13, 8], [13, 8]]) {
    darkParts.push(makeCyl(0.35, 0.35, 7.4, 8, 95 + cx, 3.7, 148 + cz));
  }

  // Merge infield static buildings into 4 draw calls
  const cMesh = new THREE.Mesh(mergeGeometries(concreteParts), mats.concrete);
  cMesh.receiveShadow = true;
  group.add(cMesh);

  const rMesh = new THREE.Mesh(mergeGeometries(roofParts), mats.roof);
  group.add(rMesh);

  const aMesh = new THREE.Mesh(mergeGeometries(accentParts), mats.stadiumAccent);
  group.add(aMesh);

  const dMesh = new THREE.Mesh(mergeGeometries(darkParts), mats.darkMetal);
  group.add(dMesh);

  // 3) Parked Racing Team Transporter Haulers in paddock (1 InstancedMesh = 1 draw call!)
  const trailer = new THREE.BoxGeometry(2.6, 4.0, 16.5);
  trailer.translate(0, 2.5, -2.0);
  const cab = new THREE.BoxGeometry(2.5, 3.1, 3.6);
  cab.translate(0, 2.0, 8.2);
  const haulerGeo = mergeGeometries([trailer, cab]);
  const haulerMat = new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.25 });
  const haulerCount = 24;
  const haulers = new THREE.InstancedMesh(haulerGeo, haulerMat, haulerCount);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  const teamCols = [0xdc2626, 0x1d4ed8, 0xea580c, 0x059669, 0x6d28d9, 0xeab308, 0xf8fafc, 0x0284c7, 0x1e293b];
  for (let i = 0; i < haulerCount; i++) {
    const row = Math.floor(i / 12);
    const slot = i % 12;
    dummy.position.set(-145 + slot * 20, 0, row === 0 ? -52 : -22);
    dummy.rotation.set(0, row === 0 ? 0 : Math.PI, 0);
    dummy.updateMatrix();
    haulers.setMatrixAt(i, dummy.matrix);
    col.setHex(teamCols[i % teamCols.length]);
    haulers.setColorAt(i, col);
  }
  haulers.instanceMatrix.needsUpdate = true;
  if (haulers.instanceColor) haulers.instanceColor.needsUpdate = true;
  group.add(haulers);

  // 4) Painted Frontstretch Infield Grass Logo ("OVAL THUNDER INTERNATIONAL SUPERSPEEDWAY")
  const logoTex = createInfieldLogoTexture(maxAniso);
  const logoMat = new THREE.MeshLambertMaterial({
    map: logoTex,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  });
  const logoGeo = new THREE.PlaneGeometry(185, 62);
  logoGeo.rotateX(-Math.PI / 2);
  // Orient readable from the frontstretch grandstands & chase cam looking across frontstretch
  logoGeo.translate(-15, 0.025, 162);
  const logoMesh = new THREE.Mesh(logoGeo, logoMat);
  group.add(logoMesh);

  return { group, extraTextures: [logoTex], extraMaterials: [haulerMat, logoMat] };
}

// ---------------------------------------------------------------------------
// Massive Multi-Tier Grandstands + Crowd Seat Collector
// ---------------------------------------------------------------------------

function buildGrandstandsAndCollectSeats(mats) {
  const concreteParts = [];
  const wallParts = [];
  const steelParts = [];
  const glassParts = [];
  const roofParts = [];
  const bannerParts = [];

  // Flat typed-like JS array of seat slots: [x, y, z, yawFacingTrack, stadiumAngle]
  const seatSlots = [];
  const rng = createRng(9001);

  /**
   * Builds a curved or straight grandstand tier following track arc s in [sStart, sEnd].
   * Collects dense spectator seat coordinates along every stepped concrete row!
   */
  const addTier = ({
    sStart,
    sEnd,
    segLen,
    dStart,
    yStart,
    rows,
    rowDepth,
    rowRise,
    seatSpacing,
    hasRoof,
    hasSuites,
    hasFasciaBanner,
    hasBackColumns,
  }) => {
    const totalLen = sEnd - sStart;
    const nSegs = Math.max(4, Math.round(totalLen / segLen));
    const ds = totalLen / nSegs;

    const c0 = {}, c1 = {}, cm = {};
    const dEnd = dStart + rows * rowDepth;
    const yEnd = yStart + rows * rowRise;

    for (let i = 0; i < nSegs; i++) {
      const sa = sStart + i * ds;
      const sb = sa + ds;
      const sm = 0.5 * (sa + sb);
      centerAt(sa, c0);
      centerAt(sb, c1);
      centerAt(sm, cm);

      // Compute true outer arc width at mid-depth so curved turn stands meet seamlessly!
      const dMid = 0.5 * (dStart + dEnd);
      const ax = c0.x + c0.nx * dMid, az = c0.z + c0.nz * dMid;
      const bx = c1.x + c1.nx * dMid, bz = c1.z + c1.nz * dMid;
      const chordW = Math.hypot(bx - ax, bz - az) + 0.45;
      // Local +Z points OUTWARD (away from track); local -Z faces the track!
      const yaw = Math.atan2(cm.nx, cm.nz);
      const yawFacingTrack = yaw + Math.PI;
      const stadiumAngle = Math.atan2(cm.z, cm.x);

      // Sloped concrete deck slab supporting the seating bowl
      const slopeLen = Math.hypot(rows * rowDepth, rows * rowRise);
      const slopeAng = Math.atan2(rows * rowRise, rows * rowDepth);
      const midY = 0.5 * (yStart + yEnd) - 0.55;
      const deckX = cm.x + cm.nx * dMid;
      const deckZ = cm.z + cm.nz * dMid;
      concreteParts.push(makeBox(chordW, 1.1, slopeLen + 0.6, deckX, midY, deckZ, yaw, -slopeAng));

      // Front fascia wall / walkway barrier at bottom of tier
      const fX = cm.x + cm.nx * (dStart - 0.35);
      const fZ = cm.z + cm.nz * (dStart - 0.35);
      wallParts.push(makeBox(chordW, 1.85, 0.6, fX, yStart - 0.35, fZ, yaw));

      // Front dark safety railing
      steelParts.push(makeBox(chordW, 0.14, 0.12, fX, yStart + 0.92, fZ, yaw));

      // Bold speedway fascia banner on upper deck front
      if (hasFasciaBanner) {
        const bX = cm.x + cm.nx * (dStart - 0.72);
        const bZ = cm.z + cm.nz * (dStart - 0.72);
        const banner = new THREE.PlaneGeometry(chordW, 2.35);
        banner.rotateY(yawFacingTrack);
        banner.translate(bX, yStart - 0.5, bZ);
        bannerParts.push(banner);
      }

      // Concrete aisle stairway every 2nd bay (clearly visible vertical stadium stripes)
      if (i % 2 === 0) {
        const stX = cm.x + cm.nx * dMid;
        const stZ = cm.z + cm.nz * dMid;
        concreteParts.push(makeBox(1.5, 0.45, slopeLen, stX, midY + 0.62, stZ, yaw, -slopeAng));
      }

      // Rear back-wall enclosure & structural steel support columns
      if (hasBackColumns) {
        const backX = cm.x + cm.nx * (dEnd + 1.2);
        const backZ = cm.z + cm.nz * (dEnd + 1.2);
        // Back wall enclosing under-stadium concourse
        wallParts.push(makeBox(chordW, yEnd * 0.85, 0.9, backX, yEnd * 0.425, backZ, yaw));
        // Heavy steel support pier
        steelParts.push(makeBox(1.1, yEnd + 2.0, 1.4, backX, (yEnd + 2.0) * 0.5, backZ, yaw));
        // Front concourse pier if elevated upper deck
        if (yStart > 8) {
          const fpX = cm.x + cm.nx * (dStart + 2.0);
          const fpZ = cm.z + cm.nz * (dStart + 2.0);
          steelParts.push(makeBox(0.9, yStart - 0.5, 0.9, fpX, (yStart - 0.5) * 0.5, fpZ, yaw));
        }
      }

      // Luxury Skyboxes & Broadcast Press Box crowning top of mega-grandstand
      if (hasSuites) {
        const sD = dEnd + 2.6;
        const sX = cm.x + cm.nx * sD;
        const sZ = cm.z + cm.nz * sD;
        // Suite structure box
        wallParts.push(makeBox(chordW, 6.2, 7.5, sX, yEnd + 3.1, sZ, yaw));
        // Gleaming dark tinted panoramic suite windows facing the track
        const gX = cm.x + cm.nx * (sD - 3.9);
        const gZ = cm.z + cm.nz * (sD - 3.9);
        glassParts.push(makeBox(chordW * 0.94, 3.6, 0.35, gX, yEnd + 3.4, gZ, yaw));
      }

      // Cantilevered Stadium Roof Canopy
      if (hasRoof) {
        const rD = dEnd - 9.5;
        const rX = cm.x + cm.nx * rD;
        const rZ = cm.z + cm.nz * rD;
        const rY = yEnd + (hasSuites ? 7.2 : 5.2);
        roofParts.push(makeBox(chordW + 0.5, 0.85, 29.0, rX, rY, rZ, yaw, 0.08));
        // Cantilever roof support truss rib
        steelParts.push(makeBox(0.6, 1.8, 27.5, rX, rY - 1.1, rZ, yaw, 0.08));
      }

      // Sample individual cheering spectator seats along every row!
      for (let r = 0; r < rows; r++) {
        const rd = dStart + (r + 0.5) * rowDepth;
        const ry = yStart + r * rowRise + 0.08;
        const rAx = c0.x + c0.nx * rd, rAz = c0.z + c0.nz * rd;
        const rBx = c1.x + c1.nx * rd, rBz = c1.z + c1.nz * rd;
        const rowLen = Math.hypot(rBx - rAx, rBz - rAz);
        const nSeats = Math.max(1, Math.floor(rowLen / seatSpacing));

        for (let k = 0; k < nSeats; k++) {
          const frac = (k + 0.25 + rng() * 0.5) / nSeats;
          // Leave clean aisle gap where stairs are placed
          if (i % 2 === 0 && Math.abs(frac - 0.5) < 0.065) continue;
          // ~93% packed race-day sellout attendance!
          if (rng() > 0.93) continue;
          const sx = rAx + (rBx - rAx) * frac;
          const sz = rAz + (rBz - rAz) * frac;
          seatSlots.push(sx, ry, sz, yawFacingTrack + (rng() - 0.5) * 0.22, stadiumAngle);
        }
      }
    }
  };

  const L = TRACK.length;

  // 1) FRONTSTRETCH MEGA-GRANDSTAND (x in [-385..+385] -> spans s in [L-385..L] and [0..385])
  // Lower Bowl (16 rows) + Upper Deck (20 rows) + Luxury Skyboxes + Cantilevered Roof
  const frontSections = [
    [L - 385, L],
    [0, 385],
  ];
  for (const [sa, sb] of frontSections) {
    // Lower bowl
    addTier({
      sStart: sa, sEnd: sb, segLen: 18,
      dStart: 21.5, yStart: 3.4, rows: 16, rowDepth: 1.18, rowRise: 0.62,
      seatSpacing: 2.15,
      hasRoof: false, hasSuites: false, hasFasciaBanner: false, hasBackColumns: true,
    });
    // Towering upper deck + suites + roof canopy
    addTier({
      sStart: sa, sEnd: sb, segLen: 18,
      dStart: 42.5, yStart: 16.5, rows: 20, rowDepth: 1.25, rowRise: 0.88,
      seatSpacing: 2.25,
      hasRoof: true, hasSuites: true, hasFasciaBanner: true, hasBackColumns: true,
    });
  }

  // 2) TURN 1-2 SWEEPING CURVED GRANDSTAND (s in [415..985], towering over 24° banked Turn 1!)
  addTier({
    sStart: 415, sEnd: 985, segLen: 22,
    dStart: 22.0, yStart: 10.6, rows: 14, rowDepth: 1.22, rowRise: 0.66,
    seatSpacing: 2.65,
    hasRoof: false, hasSuites: false, hasFasciaBanner: false, hasBackColumns: true,
  });
  addTier({
    sStart: 430, sEnd: 940, segLen: 22,
    dStart: 41.0, yStart: 21.5, rows: 14, rowDepth: 1.28, rowRise: 0.84,
    seatSpacing: 2.85,
    hasRoof: false, hasSuites: false, hasFasciaBanner: true, hasBackColumns: true,
  });

  // 3) TURN 3-4 SWEEPING CURVED GRANDSTAND (s in [2185..2755], framing exit onto frontstretch!)
  addTier({
    sStart: 2185, sEnd: 2755, segLen: 22,
    dStart: 22.0, yStart: 10.6, rows: 14, rowDepth: 1.22, rowRise: 0.66,
    seatSpacing: 2.65,
    hasRoof: false, hasSuites: false, hasFasciaBanner: false, hasBackColumns: true,
  });
  addTier({
    sStart: 2230, sEnd: 2740, segLen: 22,
    dStart: 41.0, yStart: 21.5, rows: 14, rowDepth: 1.28, rowRise: 0.84,
    seatSpacing: 2.85,
    hasRoof: false, hasSuites: false, hasFasciaBanner: true, hasBackColumns: true,
  });

  // 4) BACKSTRETCH GRANDSTAND (s in [1310..1860], 550 m packed backstretch stands!)
  addTier({
    sStart: 1310, sEnd: 1860, segLen: 20,
    dStart: 22.5, yStart: 3.6, rows: 18, rowDepth: 1.25, rowRise: 0.78,
    seatSpacing: 2.55,
    hasRoof: false, hasSuites: false, hasFasciaBanner: true, hasBackColumns: true,
  });

  const group = new THREE.Group();
  const addMerged = (arr, mat, castShadow = false, receiveShadow = false) => {
    if (!arr.length) return;
    const m = new THREE.Mesh(mergeGeometries(arr), mat);
    m.castShadow = castShadow;
    m.receiveShadow = receiveShadow;
    group.add(m);
  };

  addMerged(concreteParts, mats.grandstandConcrete, false, true);
  addMerged(wallParts, mats.stadiumWall, false, true);
  addMerged(steelParts, mats.darkMetal, false, false);
  addMerged(glassParts, mats.suiteGlass, false, false);
  addMerged(roofParts, mats.roof, false, false);
  addMerged(bannerParts, mats.fasciaBanner, false, false);

  return { group, seatSlots };
}

// ---------------------------------------------------------------------------
// Animated Cheering Crowd (25,000+ Instanced Spectators + Custom Vertex Shader)
// + Camera Flashbulb Sparkle Points
// ---------------------------------------------------------------------------

function buildSpectatorGeometry() {
  // Stylized 3D seated/cheering spectator with aPart attribute:
  // 0 = legs/seat, 1 = torso, 2 = head, 3 = left arm, 4 = right arm
  const parts = [];
  const addPart = (geo, partId) => {
    const count = geo.getAttribute('position').count;
    const attr = new Float32Array(count);
    attr.fill(partId);
    geo.setAttribute('aPart', new THREE.BufferAttribute(attr, 1));
    parts.push(geo);
  };

  // Legs / lower body (part 0)
  const legs = new THREE.BoxGeometry(0.46, 0.48, 0.34);
  legs.translate(0, 0.24, 0.04);
  addPart(legs, 0);

  // Torso / team jersey (part 1)
  const torso = new THREE.BoxGeometry(0.50, 0.62, 0.28);
  torso.translate(0, 0.78, 0);
  addPart(torso, 1);

  // Head / cap (part 2)
  const head = new THREE.BoxGeometry(0.28, 0.30, 0.28);
  head.translate(0, 1.28, 0);
  addPart(head, 2);

  // Left waving arm (part 3) — anchored near shoulder (0.31, 1.02, 0)
  const lArm = new THREE.BoxGeometry(0.14, 0.52, 0.14);
  lArm.translate(0.32, 1.24, 0.04);
  addPart(lArm, 3);

  // Right waving arm (part 4) — anchored near shoulder (-0.31, 1.02, 0)
  const rArm = new THREE.BoxGeometry(0.14, 0.52, 0.14);
  rArm.translate(-0.32, 1.24, 0.04);
  addPart(rArm, 4);

  // Merge manually preserving aPart
  let totalV = 0, totalI = 0;
  for (const g of parts) {
    totalV += g.getAttribute('position').count;
    totalI += g.index ? g.index.count : g.getAttribute('position').count;
  }
  const pos = new Float32Array(totalV * 3);
  const norm = new Float32Array(totalV * 3);
  const aPart = new Float32Array(totalV);
  const idx = new Uint32Array(totalI);
  let vo = 0, io = 0;
  for (const g of parts) {
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const ap = g.getAttribute('aPart');
    pos.set(p.array, vo * 3);
    norm.set(n.array, vo * 3);
    aPart.set(ap.array, vo);
    const src = g.index.array;
    for (let i = 0; i < src.length; i++) idx[io + i] = src[i] + vo;
    io += src.length;
    vo += p.count;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setAttribute('aPart', new THREE.BufferAttribute(aPart, 1));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}

function buildCheeringCrowd(seatSlots, fogDensity) {
  const totalSeats = Math.floor(seatSlots.length / 5);
  const rng = createRng(7777);

  // Shuffle seat indices so lowering crowdDensity thins ALL grandstands evenly!
  const order = new Uint32Array(totalSeats);
  for (let i = 0; i < totalSeats; i++) order[i] = i;
  for (let i = totalSeats - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
  }

  const specGeo = buildSpectatorGeometry();
  const phases = new Float32Array(totalSeats * 4);
  specGeo.setAttribute('aCrowdPhase', new THREE.InstancedBufferAttribute(phases, 4));

  const crowdMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uExcitement: { value: 0.45 },
      uSunDir: { value: SUN_DIR.clone() },
      uFogColor: { value: new THREE.Color(FOG_COLOR) },
      uFogDensity: { value: fogDensity },
    },
    vertexShader: `
      attribute float aPart;
      attribute vec4 aCrowdPhase; // x: phase, y: stadiumAngle, z: height/energy, w: skinSeed

      uniform float uTime;
      uniform float uExcitement;

      varying vec3 vShirtColor;
      varying vec3 vNormalW;
      varying float vPart;
      varying float vSkin;
      varying float vFogDist;

      void main() {
        vec3 p = position;
        float phase = aCrowdPhase.x;
        float ang = aCrowdPhase.y;
        float energy = aCrowdPhase.z;

        // Sweeping stadium wave travelling continuously around the oval!
        float waveArg = ang * 2.0 - uTime * 2.1;
        float wave = pow(max(0.0, sin(waveArg)), 5.0);

        // Standing up: triggered by excitement threshold or passing stadium wave
        float ex = clamp(uExcitement, 0.0, 1.0);
        float standUp = clamp(smoothstep(0.25, 0.85, ex + (energy - 0.95) * 0.55) + wave * 0.9, 0.0, 1.0);

        // Energetic bobbing / jumping
        float bobFreq = 4.2 + ex * 5.2 + energy * 1.4;
        float bobAmp = (0.04 + ex * 0.16 + wave * 0.14) * energy;
        float bob = abs(sin(uTime * bobFreq + phase)) * bobAmp;

        // Upper body & head rise when standing/cheering
        if (aPart > 0.5) {
          p.y += standUp * 0.34 + bob;
        }

        // Articulated arms: resting lower when calm, thrust overhead & waving wildly when excited or in wave!
        if (aPart > 2.5) {
          float armRaise = clamp(ex * 0.95 + wave * 1.15 - (1.0 - energy) * 0.4, 0.0, 1.0);
          float side = aPart < 3.5 ? 1.0 : -1.0;
          // Pivot around shoulder (side*0.30, 1.02 + lift)
          float lift = standUp * 0.34 + bob;
          vec2 pivot = vec2(side * 0.30, 1.02 + lift);
          vec2 rel = p.xy - pivot;
          // When armRaise = 0, hang arm down (~2.7 rad); when armRaise = 1, thrust upward & wave!
          float waveOsc = sin(uTime * (6.5 + ex * 7.5) + phase * 1.7 + side * 0.6) * (0.28 + ex * 0.32);
          float rot = side * (-(1.0 - armRaise) * 2.55 + armRaise * waveOsc);
          float cs = cos(rot), sn = sin(rot);
          p.x = pivot.x + rel.x * cs - rel.y * sn;
          p.y = pivot.y + rel.x * sn + rel.y * cs;
        }

        // Slight individual scale variation
        p.y *= (0.88 + energy * 0.20);

        vec4 worldPos = modelMatrix * instanceMatrix * vec4(p, 1.0);
        vec4 mvPos = viewMatrix * worldPos;
        gl_Position = projectionMatrix * mvPos;

        vFogDist = -mvPos.z;
        vPart = aPart;
        vSkin = aCrowdPhase.w;
        vNormalW = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
        #ifdef USE_INSTANCING_COLOR
          vShirtColor = instanceColor;
        #else
          vShirtColor = vec3(0.8, 0.2, 0.2);
        #endif
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform vec3 uFogColor;
      uniform float uFogDensity;

      varying vec3 vShirtColor;
      varying vec3 vNormalW;
      varying float vPart;
      varying float vSkin;
      varying float vFogDist;

      void main() {
        vec3 baseCol;
        if (vPart < 0.5) {
          // Dark denim / shorts
          baseCol = vec3(0.05, 0.06, 0.09);
        } else if (vPart > 1.5 && vPart < 2.5) {
          // Varied realistic skin tones (linear RGB)
          vec3 lightSkin = vec3(0.60, 0.36, 0.23);
          vec3 midSkin = vec3(0.32, 0.17, 0.09);
          vec3 darkSkin = vec3(0.11, 0.055, 0.03);
          baseCol = vSkin < 0.5
            ? mix(lightSkin, midSkin, vSkin * 2.0)
            : mix(midSkin, darkSkin, (vSkin - 0.5) * 2.0);
        } else {
          // Vibrant race-day fan shirt / jersey / sleeves
          baseCol = vShirtColor;
        }

        vec3 n = normalize(vNormalW);
        float ndl = max(dot(n, normalize(uSunDir)), 0.0);
        float hemi = n.y * 0.5 + 0.5;
        vec3 lighting = mix(vec3(0.24, 0.26, 0.28), vec3(0.48, 0.58, 0.72), hemi)
                      + vec3(1.15, 1.08, 0.96) * ndl;
        vec3 col = baseCol * lighting;

        // Match scene FogExp2
        float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * vFogDist * vFogDist);
        col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });

  const mesh = new THREE.InstancedMesh(specGeo, crowdMat, totalSeats);
  mesh.frustumCulled = false;

  // Vivid realistic race-day spectator palette (reds, blues, whites, golds, team merch, jackets)
  const shirtPalette = [
    0xdc2626, 0xef4444, 0x1d4ed8, 0x2563eb, 0xf8fafc, 0xe2e8f0,
    0xfacc15, 0xf59e0b, 0x16a34a, 0xea580c, 0x7c3aed, 0x0ea5e9,
    0x1e293b, 0x334155, 0xbe123c, 0x14b8a6, 0xf43f5e, 0xd97706,
  ];

  const dummy = new THREE.Object3D();
  const cTmp = new THREE.Color();

  for (let i = 0; i < totalSeats; i++) {
    const src = order[i] * 5;
    dummy.position.set(seatSlots[src], seatSlots[src + 1], seatSlots[src + 2]);
    dummy.rotation.set(0, seatSlots[src + 3], 0);
    dummy.scale.set(0.92 + rng() * 0.18, 0.92 + rng() * 0.18, 0.92 + rng() * 0.18);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);

    cTmp.setHex(shirtPalette[Math.floor(rng() * shirtPalette.length)]);
    // Slight individual color jitter for natural realism
    cTmp.offsetHSL((rng() - 0.5) * 0.04, (rng() - 0.5) * 0.12, (rng() - 0.5) * 0.12);
    mesh.setColorAt(i, cTmp);

    phases[i * 4] = rng() * Math.PI * 2;
    phases[i * 4 + 1] = seatSlots[src + 4];
    phases[i * 4 + 2] = 0.72 + rng() * 0.56;
    phases[i * 4 + 3] = rng();
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

  // Camera Flash-Bulb Sparkle system scattered across the packed grandstands
  const flashCount = Math.min(1200, Math.floor(totalSeats / 14));
  const fPos = new Float32Array(flashCount * 3);
  const fSeed = new Float32Array(flashCount * 2);
  for (let i = 0; i < flashCount; i++) {
    const src = order[Math.floor((i * totalSeats) / flashCount)] * 5;
    fPos[i * 3] = seatSlots[src];
    fPos[i * 3 + 1] = seatSlots[src + 1] + 1.35;
    fPos[i * 3 + 2] = seatSlots[src + 2];
    fSeed[i * 2] = rng() * 100.0;
    fSeed[i * 2 + 1] = 2.8 + rng() * 4.5;
  }
  const flashGeo = new THREE.BufferGeometry();
  flashGeo.setAttribute('position', new THREE.BufferAttribute(fPos, 3));
  flashGeo.setAttribute('aSeed', new THREE.BufferAttribute(fSeed, 2));

  const flashMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uExcitement: { value: 0.45 },
    },
    vertexShader: `
      attribute vec2 aSeed;
      uniform float uTime;
      uniform float uExcitement;
      varying float vSpark;
      void main() {
        float t = uTime * (1.2 + uExcitement * 2.4) * aSeed.y + aSeed.x;
        float pulse = pow(max(0.0, sin(t) * sin(t * 2.37 + aSeed.x)), 26.0);
        vSpark = pulse * smoothstep(0.18, 0.95, uExcitement);
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPos;
        gl_PointSize = clamp((1600.0 / max(10.0, -mvPos.z)) * (0.4 + vSpark * 1.4), 0.0, 26.0) * step(0.04, vSpark);
      }
    `,
    fragmentShader: `
      varying float vSpark;
      void main() {
        vec2 uv = gl_PointCoord - vec2(0.5);
        float r = length(uv);
        if (r > 0.5) discard;
        // Star-like camera flash core + cross flare
        float core = exp(-r * r * 36.0);
        float flare = exp(-abs(uv.x) * 28.0) * exp(-abs(uv.y) * 6.0)
                    + exp(-abs(uv.y) * 28.0) * exp(-abs(uv.x) * 6.0);
        float alpha = (core + flare * 0.45) * vSpark;
        gl_FragColor = vec4(1.0, 0.97, 0.88, alpha);
      }
    `,
  });
  const flashPoints = new THREE.Points(flashGeo, flashMat);
  flashPoints.frustumCulled = false;

  return {
    crowdMesh: mesh,
    crowdMat,
    crowdMax: totalSeats,
    flashPoints,
    flashMat,
  };
}

// ---------------------------------------------------------------------------
// Infield Scoring Pylon Tower (CanvasTexture updated <= 2 Hz)
// ---------------------------------------------------------------------------

function buildScoringPylon(mats, maxAniso) {
  const group = new THREE.Group();
  // Iconic 4-sided LED tower inside frontstretch infield near start/finish
  group.position.set(-16, 0, 186);

  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 512;
  const ctx = canvas.getContext('2d');

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;

  const drawStandings = (rows) => {
    ctx.fillStyle = '#070b14';
    ctx.fillRect(0, 0, 256, 512);

    // Top racing header
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(0, 0, 256, 56);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'italic 900 24px Impact, "Arial Black", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('OVAL THUNDER', 128, 29);

    ctx.fillStyle = '#facc15';
    ctx.fillRect(0, 56, 256, 5);

    const list = Array.isArray(rows) && rows.length > 0
      ? rows
      : [
          { pos: 1, number: '24', name: 'VOLT' },
          { pos: 2, number: '48', name: 'STRAT' },
          { pos: 3, number: '18', name: 'IGNIT' },
          { pos: 4, number: '88', name: 'APEX' },
          { pos: 5, number: '11', name: 'TURBO' },
          { pos: 6, number: '22', name: 'TITAN' },
          { pos: 7, number: '09', name: 'REDLN' },
          { pos: 8, number: '42', name: 'SUMMT' },
          { pos: 9, number: '04', name: 'NORTH' },
          { pos: 10, number: '19', name: 'VORTX' },
          { pos: 11, number: '77', name: 'SOLAR' },
          { pos: 12, number: '99', name: 'KINTC' },
        ];

    const maxRows = Math.min(12, list.length);
    const rowH = 36;
    for (let i = 0; i < maxRows; i++) {
      const r = list[i] || {};
      const y = 70 + i * rowH;
      // Subtle alternating LED row scanline background
      ctx.fillStyle = i === 0 ? 'rgba(250, 204, 21, 0.16)' : (i % 2 === 0 ? '#0e1524' : '#090e1a');
      ctx.fillRect(6, y, 244, rowH - 4);

      // Position badge
      ctx.fillStyle = i === 0 ? '#facc15' : i < 3 ? '#f8fafc' : '#94a3b8';
      ctx.font = '900 22px Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(String(r.pos ?? (i + 1)), 38, y + 17);

      // Car number in bright LED amber
      ctx.fillStyle = '#f59e0b';
      ctx.textAlign = 'center';
      ctx.fillText('#' + String(r.number ?? '--').slice(0, 3), 86, y + 17);

      // Driver short name
      ctx.fillStyle = i === 0 ? '#fde047' : '#f1f5f9';
      ctx.font = '700 20px Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(String(r.name ?? 'RACER').toUpperCase().slice(0, 8), 124, y + 17);
    }

    tex.needsUpdate = true;
  };

  drawStandings(null);

  // Steel base pedestal + top crown cap (merged 1 mesh)
  const frameGeo = mergeGeometries([
    makeCyl(1.4, 1.8, 6.0, 10, 0, 3.0, 0),
    makeBox(5.2, 2.2, 5.2, 0, 27.6, 0),
    makeBox(4.8, 1.0, 4.8, 0, 6.2, 0),
  ]);
  group.add(new THREE.Mesh(frameGeo, mats.darkMetal));

  // 4-sided glowing LED screen shaft
  const screenGeo = new THREE.BoxGeometry(4.4, 20.2, 4.4);
  screenGeo.translate(0, 16.6, 0);
  const screenMat = new THREE.MeshBasicMaterial({ map: tex });
  group.add(new THREE.Mesh(screenGeo, screenMat));

  return { group, drawStandings, screenMat, tex };
}

// ---------------------------------------------------------------------------
// Start/Finish Overhead Gantry & Animated Flag Stand
// ---------------------------------------------------------------------------

function buildStartGantryAndFlag(mats, maxAniso) {
  const group = new THREE.Group();
  // Positioned at s = 0 -> x = 0, z = TRACK.radius (250)
  const zCenter = TRACK.radius;
  const yOuter = surfaceHeight(0, TRACK.outerEdge);
  const bridgeY = yOuter + TRACK.wallHeight + TRACK.fenceHeight + 2.6; // clears catch fence cleanly!

  // Steel truss columns & overhead span (merged 1 mesh)
  const steelParts = [];
  // Inner pylon (at apron edge d = -20.5 -> z = 229.5)
  steelParts.push(makeBox(1.4, bridgeY + 2.0, 1.4, 0, (bridgeY + 2.0) * 0.5, zCenter - 20.8));
  // Outer pylon (outside wall d = +13.2 -> z = 263.2)
  steelParts.push(makeBox(1.6, bridgeY + 2.5, 1.6, 0, (bridgeY + 2.5) * 0.5, zCenter + 13.2));
  // Overhead horizontal span beam across track width
  steelParts.push(makeBox(3.4, 2.6, 36.5, 0, bridgeY, zCenter - 3.8));
  // Official Flagman Starter's Platform overhanging outer edge of frontstretch!
  const standY = yOuter + TRACK.wallHeight + 2.8;
  steelParts.push(makeBox(4.2, 0.35, 3.2, 0, standY, zCenter + 10.6));
  steelParts.push(makeBox(4.2, 1.1, 0.18, 0, standY + 0.65, zCenter + 9.1));
  // Flagpole
  steelParts.push(makeCyl(0.06, 0.07, 4.2, 8, 0.2, standY + 2.6, zCenter + 9.3, 0.35, 0, 0));

  group.add(new THREE.Mesh(mergeGeometries(steelParts), mats.darkMetal));

  // Overhead Start/Finish Banner Sign facing approaching cars (-X direction) and trailing (+X)
  const bCanvas = document.createElement('canvas');
  bCanvas.width = 1024; bCanvas.height = 128;
  const bctx = bCanvas.getContext('2d');
  bctx.fillStyle = '#0f2342';
  bctx.fillRect(0, 0, 1024, 128);
  bctx.fillStyle = '#dc2626';
  bctx.fillRect(0, 0, 1024, 16);
  bctx.fillStyle = '#facc15';
  bctx.fillRect(0, 114, 1024, 14);
  bctx.fillStyle = '#ffffff';
  bctx.font = 'italic 900 54px Impact, "Arial Black", sans-serif';
  bctx.textAlign = 'center';
  bctx.textBaseline = 'middle';
  bctx.fillText('OVAL THUNDER  •  START / FINISH', 512, 66);

  const bTex = new THREE.CanvasTexture(bCanvas);
  bTex.colorSpace = THREE.SRGBColorSpace;
  bTex.anisotropy = maxAniso;
  const bMat = new THREE.MeshBasicMaterial({ map: bTex });

  const signA = new THREE.PlaneGeometry(31, 2.4);
  signA.rotateY(-Math.PI / 2); // faces -X (oncoming cars!)
  signA.translate(-1.76, bridgeY, zCenter - 3.8);
  const signB = new THREE.PlaneGeometry(31, 2.4);
  signB.rotateY(Math.PI / 2);  // faces +X
  signB.translate(+1.76, bridgeY, zCenter - 3.8);
  group.add(new THREE.Mesh(mergeGeometries([signA, signB]), bMat));

  // Glowing Flag Status LED Light Bar mounted beneath overhead bridge
  const ledMat = new THREE.MeshBasicMaterial({ color: 0x22c55e });
  const ledGeo = new THREE.BoxGeometry(0.6, 0.65, 22.0);
  ledGeo.translate(-1.6, bridgeY - 1.55, zCenter - 3.8);
  const ledMesh = new THREE.Mesh(ledGeo, ledMat);
  group.add(ledMesh);

  // Animated Waving Flag Cloth (ShaderMaterial ripples realistically in the breeze)
  const checkerTex = createCheckeredFlagTexture();
  const flagGeo = new THREE.PlaneGeometry(3.2, 2.0, 14, 6);
  // Shift so left edge x=0 attaches to pole
  flagGeo.translate(1.6, 0, 0);
  const flagMat = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uColor: { value: new THREE.Color(0x22c55e) },
      uUseChecker: { value: 0.0 },
      uCheckerTex: { value: checkerTex },
    },
    vertexShader: `
      uniform float uTime;
      varying vec2 vUv;
      varying float vWave;
      void main() {
        vUv = uv;
        vec3 p = position;
        float flex = uv.x;
        float w = sin(uv.x * 7.5 - uTime * 9.0 + uv.y * 1.5) * 0.28 * flex;
        p.z += w;
        p.y += cos(uv.x * 5.0 - uTime * 7.5) * 0.08 * flex;
        vWave = w;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uUseChecker;
      uniform sampler2D uCheckerTex;
      varying vec2 vUv;
      varying float vWave;
      void main() {
        vec3 base = mix(uColor, texture2D(uCheckerTex, vUv).rgb, uUseChecker);
        float shade = 0.85 + vWave * 0.65;
        gl_FragColor = vec4(base * shade, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const flagMesh = new THREE.Mesh(flagGeo, flagMat);
  flagMesh.position.set(0.2, standY + 3.9, zCenter + 10.1);
  // Angle flag outward over the track so drivers clearly see it!
  flagMesh.rotation.y = Math.PI * 0.82;
  group.add(flagMesh);

  return {
    group,
    flagMat,
    ledMat,
    flagMesh,
    extraTextures: [bTex, checkerTex],
    extraMaterials: [bMat, ledMat, flagMat],
  };
}

// ---------------------------------------------------------------------------
// Stadium Floodlight Towers, Distant Horizon Hills/Skyline, Parking & Trees
// ---------------------------------------------------------------------------

function buildLightTowers(mats) {
  const poleParts = [];
  const lampParts = [];
  const count = 26;
  const c = {};
  for (let i = 0; i < count; i++) {
    const s = (i / count) * TRACK.length;
    centerAt(s, c);
    // Stand behind grandstands on frontstretch/turns, closer on open sections
    const isFront = c.seg === 0;
    const dTower = isFront ? 86 : 68;
    const x = c.x + c.nx * dTower;
    const z = c.z + c.nz * dTower;
    const h = isFront ? 54 : 46;
    const yaw = Math.atan2(c.nx, c.nz);

    poleParts.push(makeCyl(0.45, 0.95, h, 8, x, h / 2, z));
    // Floodlight cross-rack tilted downward toward track
    poleParts.push(makeBox(9.5, 4.6, 1.2, x, h, z, yaw, -0.35));
    // Glowing lamp bank facing the track (-n)
    const lx = x - c.nx * 0.72;
    const lz = z - c.nz * 0.72;
    lampParts.push(makeBox(8.8, 3.9, 0.35, lx, h - 0.1, lz, yaw, -0.35));
  }

  const group = new THREE.Group();
  group.add(new THREE.Mesh(mergeGeometries(poleParts), mats.darkMetal));
  const lampMat = new THREE.MeshBasicMaterial({ color: 0xfff8e7 });
  group.add(new THREE.Mesh(mergeGeometries(lampParts), lampMat));
  return { group, extraMaterials: [lampMat] };
}

function buildDistantHorizon() {
  const group = new THREE.Group();

  // 1) Rolling distant mountain/hill ring surrounding the speedway (radius 1050..1850 m)
  const radSegs = 96;
  const ringSegs = 4;
  const radii = [980, 1240, 1520, 1860];
  const pos = [];
  const col = [];
  const idx = [];

  for (let r = 0; r < ringSegs; r++) {
    const R = radii[r];
    for (let i = 0; i <= radSegs; i++) {
      const a = (i / radSegs) * Math.PI * 2;
      const x = Math.cos(a) * R * 1.18;
      const z = Math.sin(a) * R * 0.92;
      let y = -1.0;
      if (r === 1) {
        y = 18 + Math.sin(a * 5.0) * 14 + Math.cos(a * 11.0 + 1.2) * 9 + Math.sin(a * 17.0) * 5;
      } else if (r === 2) {
        y = 58 + Math.sin(a * 4.0 + 0.7) * 32 + Math.cos(a * 9.0) * 18 + Math.sin(a * 15.0) * 10;
      } else if (r === 3) {
        y = 14;
      }
      pos.push(x, y, z);
      // Natural hazy distant forest green-blue gradient
      const t = r / (ringSegs - 1);
      col.push(0.22 + t * 0.14, 0.34 + t * 0.12, 0.24 + t * 0.20);
    }
  }
  const stride = radSegs + 1;
  for (let r = 0; r < ringSegs - 1; r++) {
    for (let i = 0; i < radSegs; i++) {
      const a = r * stride + i;
      const b = a + 1;
      const c = (r + 1) * stride + i;
      const d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }
  const hillGeo = new THREE.BufferGeometry();
  hillGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  hillGeo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  hillGeo.setIndex(idx);
  hillGeo.computeVertexNormals();

  const hillMat = new THREE.MeshLambertMaterial({ vertexColors: true });
  group.add(new THREE.Mesh(hillGeo, hillMat));

  // 2) Subtle distant city skyline silhouette along northern horizon (behind backstretch)
  const rng = createRng(3030);
  const bldParts = [];
  for (let i = 0; i < 42; i++) {
    const a = -Math.PI * 0.72 + (i / 42) * Math.PI * 0.44;
    const dist = 1120 + rng() * 160;
    const bw = 18 + rng() * 28;
    const bh = 38 + rng() * 105 * Math.sin((i / 42) * Math.PI);
    const bd = 18 + rng() * 26;
    bldParts.push(makeBox(bw, bh, bd, Math.cos(a) * dist, bh / 2 - 2, Math.sin(a) * dist, rng() * 0.5));
  }
  const cityMat = new THREE.MeshLambertMaterial({ color: 0x6f829c });
  group.add(new THREE.Mesh(mergeGeometries(bldParts), cityMat));

  return { group, extraMaterials: [hillMat, cityMat] };
}

function buildParkingLotsAndTrees(mats) {
  const group = new THREE.Group();
  const rng = createRng(8080);

  // 1) Paved parking lots outside frontstretch & backstretch grandstands
  const lotParts = [];
  const lot1 = new THREE.PlaneGeometry(780, 145);
  lot1.rotateX(-Math.PI / 2);
  lot1.translate(0, 0.02, 425);
  lotParts.push(lot1);

  const lot2 = new THREE.PlaneGeometry(580, 120);
  lot2.rotateX(-Math.PI / 2);
  lot2.translate(0, 0.02, -395);
  lotParts.push(lot2);
  group.add(new THREE.Mesh(mergeGeometries(lotParts), mats.pitAsphalt));

  // 2) ~850 Instanced Parked Spectator Cars (1 draw call!)
  const body = new THREE.BoxGeometry(1.9, 0.75, 4.4);
  body.translate(0, 0.52, 0);
  const cabin = new THREE.BoxGeometry(1.65, 0.55, 2.2);
  cabin.translate(0, 1.12, -0.2);
  const pCarGeo = mergeGeometries([body, cabin]);
  const pCarMat = new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.3 });

  const carPositions = [];
  // Frontstretch lot rows
  for (let row = 0; row < 10; row++) {
    const z = 368 + row * 12.5;
    for (let x = -350; x <= 350; x += 6.2) {
      if (rng() > 0.62) continue;
      carPositions.push(x + (rng() - 0.5) * 0.6, z + (rng() - 0.5) * 0.5, (row % 2) * Math.PI + (rng() - 0.5) * 0.08);
    }
  }
  // Backstretch lot rows
  for (let row = 0; row < 7; row++) {
    const z = -352 - row * 13.0;
    for (let x = -255; x <= 255; x += 6.8) {
      if (rng() > 0.58) continue;
      carPositions.push(x + (rng() - 0.5) * 0.6, z + (rng() - 0.5) * 0.5, (row % 2) * Math.PI + (rng() - 0.5) * 0.08);
    }
  }
  const nCars = Math.floor(carPositions.length / 3);
  const parkedMesh = new THREE.InstancedMesh(pCarGeo, pCarMat, nCars);
  const dummy = new THREE.Object3D();
  const cTmp = new THREE.Color();
  const autoCols = [0xf8fafc, 0xcbd5e1, 0x475569, 0x1e293b, 0x991b1b, 0x1e40af, 0x166534, 0x92400e, 0xd97706];
  for (let i = 0; i < nCars; i++) {
    dummy.position.set(carPositions[i * 3], 0.02, carPositions[i * 3 + 1]);
    dummy.rotation.set(0, carPositions[i * 3 + 2], 0);
    dummy.scale.set(0.95 + rng() * 0.15, 0.92 + rng() * 0.25, 0.92 + rng() * 0.18);
    dummy.updateMatrix();
    parkedMesh.setMatrixAt(i, dummy.matrix);
    cTmp.setHex(autoCols[Math.floor(rng() * autoCols.length)]);
    parkedMesh.setColorAt(i, cTmp);
  }
  parkedMesh.instanceMatrix.needsUpdate = true;
  if (parkedMesh.instanceColor) parkedMesh.instanceColor.needsUpdate = true;
  group.add(parkedMesh);

  // 3) ~680 Instanced Trees around outer perimeter & parking edges (2 draw calls: trunks + canopies)
  const trunkGeo = new THREE.CylinderGeometry(0.32, 0.52, 4.2, 6);
  trunkGeo.translate(0, 2.1, 0);
  const c1 = new THREE.ConeGeometry(3.8, 7.2, 7);
  c1.translate(0, 6.2, 0);
  const c2 = new THREE.ConeGeometry(2.9, 6.0, 7);
  c2.translate(0, 9.6, 0);
  const canopyGeo = mergeGeometries([c1, c2]);

  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x4a3525 });
  const canopyMat = new THREE.MeshLambertMaterial({ color: 0xffffff });

  const treeCoords = [];
  for (let i = 0; i < 680; i++) {
    const a = rng() * Math.PI * 2;
    const radScale = 1.0 + rng() * 0.58;
    const tx = Math.cos(a) * (760 * radScale);
    const tz = Math.sin(a) * (460 * radScale);
    // Keep clear of stadium footprint and parking lots
    const inStadium = Math.abs(tx) < 470 && Math.abs(tz) < 355;
    const inTurnEast = Math.hypot(tx - 400, tz) < 345;
    const inTurnWest = Math.hypot(tx + 400, tz) < 345;
    const inFrontLot = Math.abs(tx) < 405 && tz > 345 && tz < 510;
    const inBackLot = Math.abs(tx) < 305 && tz < -330 && tz > -465;
    if (inStadium || inTurnEast || inTurnWest || inFrontLot || inBackLot) continue;
    treeCoords.push(tx, tz, 0.8 + rng() * 0.85);
  }
  const nTrees = Math.floor(treeCoords.length / 3);
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, nTrees);
  const canopies = new THREE.InstancedMesh(canopyGeo, canopyMat, nTrees);
  const greenPalette = [0x2d5a27, 0x36692e, 0x244a20, 0x3e7532, 0x467a34];

  for (let i = 0; i < nTrees; i++) {
    const s = treeCoords[i * 3 + 2];
    dummy.position.set(treeCoords[i * 3], 0, treeCoords[i * 3 + 1]);
    dummy.rotation.set(0, rng() * Math.PI * 2, 0);
    dummy.scale.set(s, s * (0.9 + rng() * 0.35), s);
    dummy.updateMatrix();
    trunks.setMatrixAt(i, dummy.matrix);
    canopies.setMatrixAt(i, dummy.matrix);
    cTmp.setHex(greenPalette[Math.floor(rng() * greenPalette.length)]);
    canopies.setColorAt(i, cTmp);
  }
  trunks.instanceMatrix.needsUpdate = true;
  canopies.instanceMatrix.needsUpdate = true;
  if (canopies.instanceColor) canopies.instanceColor.needsUpdate = true;
  group.add(trunks);
  group.add(canopies);

  return { group, extraMaterials: [pCarMat, trunkMat, canopyMat] };
}

// ---------------------------------------------------------------------------
// World Class (SPEC.md contract)
// ---------------------------------------------------------------------------

export class World {
  constructor(scene, renderer, quality = DEFAULT_QUALITY) {
    this._scene = scene;
    this._renderer = renderer;
    this._quality = { ...DEFAULT_QUALITY, ...(quality || {}) };
    this._root = new THREE.Group();
    this._root.name = 'OvalThunderWorld';
    this._disposables = { geometries: [], materials: [], textures: [] };

    const maxAniso = renderer && renderer.capabilities
      ? Math.min(8, renderer.capabilities.getMaxAnisotropy())
      : 4;

    // 1) Fog & Environment Reflections (PMREM)
    // 1) Scene Fog, Sky Background Failsafe & Procedural PMREM Reflections
    const fogDensity = this._computeFogDensity(this._quality.drawDistance);
    this._fog = new THREE.FogExp2(FOG_COLOR, fogDensity);
    scene.fog = this._fog;
    scene.background = new THREE.Color(FOG_COLOR);

    if (renderer) {
      this._envRT = buildProceduralEnvMap(renderer);
      scene.environment = this._envRT.texture;
    } else {
      this._envRT = null;
    }

    // 2) Sky Dome (follows camera each frame, rendered first behind everything)
    const sky = createSkyDome();
    sky.mesh.renderOrder = -1000;
    sky.mesh.frustumCulled = false;
    this._skyMesh = sky.mesh;
    this._skyMat = sky.mat;
    this._root.add(sky.mesh);

    // 3) Lights (Hemisphere + Shadow-casting Sun + Subtle Cool Fill)
    this._hemiLight = new THREE.HemisphereLight(0xa6d0ff, 0x4b5c3e, 0.88);
    this._root.add(this._hemiLight);

    this._sunLight = new THREE.DirectionalLight(0xfff4e0, 2.35);
    this._sunLight.position.copy(SUN_DIR).multiplyScalar(180);
    this._sunLight.castShadow = !!this._quality.shadows;
    const smSize = this._quality.shadowMapSize || 2048;
    this._sunLight.shadow.mapSize.set(smSize, smSize);
    this._sunLight.shadow.camera.near = 20;
    this._sunLight.shadow.camera.far = 420;
    const halfFrustum = 65; // ~130 m tight shadow frustum around focusPos
    this._sunLight.shadow.camera.left = -halfFrustum;
    this._sunLight.shadow.camera.right = halfFrustum;
    this._sunLight.shadow.camera.top = halfFrustum;
    this._sunLight.shadow.camera.bottom = -halfFrustum;
    this._sunLight.shadow.bias = -0.00045;
    this._sunLight.shadow.normalBias = 0.035;
    this._root.add(this._sunLight);
    this._root.add(this._sunLight.target);

    this._fillLight = new THREE.DirectionalLight(0x88b4e8, 0.38);
    this._fillLight.position.set(-140, 90, -120);
    this._root.add(this._fillLight);

    // 4) Procedural Textures & Shared Materials
    const asphaltTex = createAsphaltTextures(maxAniso);
    const apronTex = createApronTexture(maxAniso);
    const sfTex = createStartFinishTexture(maxAniso);
    const grassTex = createGrassTexture(maxAniso);
    const saferTex = createSaferWallTexture(maxAniso);
    const fenceTex = createCatchFenceTexture(maxAniso);
    const fasciaTex = createFasciaBannerTexture(maxAniso);

    this._disposables.textures.push(
      asphaltTex.map, asphaltTex.roughnessMap, apronTex, sfTex, grassTex, saferTex, fenceTex, fasciaTex
    );

    const mats = {
      asphalt: new THREE.MeshStandardMaterial({
        map: asphaltTex.map,
        roughnessMap: asphaltTex.roughnessMap,
        roughness: 0.64,
        metalness: 0.14,
        envMapIntensity: 1.55,
      }),
      apron: new THREE.MeshStandardMaterial({
        map: apronTex,
        roughness: 0.88,
        metalness: 0.04,
      }),
      pitAsphalt: new THREE.MeshStandardMaterial({
        color: 0x3b3f47,
        roughness: 0.90,
        metalness: 0.03,
      }),
      startFinish: new THREE.MeshStandardMaterial({
        map: sfTex,
        roughness: 0.72,
        metalness: 0.04,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      }),
      gridPaint: new THREE.MeshBasicMaterial({
        color: 0xe2e8f0,
        transparent: true,
        opacity: 0.65,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      }),
      grass: new THREE.MeshLambertMaterial({ map: grassTex }),
      embankment: new THREE.MeshLambertMaterial({ color: 0x5c6652 }),
      saferWall: new THREE.MeshStandardMaterial({
        map: saferTex,
        roughness: 0.72,
        metalness: 0.06,
      }),
      insideWall: new THREE.MeshStandardMaterial({
        color: 0xd1d5db,
        roughness: 0.82,
        metalness: 0.05,
      }),
      catchFence: new THREE.MeshLambertMaterial({
        map: fenceTex,
        alphaTest: 0.35,
        transparent: false,
        side: THREE.DoubleSide,
      }),
      fencePost: new THREE.MeshStandardMaterial({
        color: 0x64748b,
        roughness: 0.45,
        metalness: 0.75,
      }),
      concrete: new THREE.MeshStandardMaterial({
        color: 0xb8bfc8,
        roughness: 0.86,
        metalness: 0.04,
      }),
      grandstandConcrete: new THREE.MeshStandardMaterial({
        color: 0x8f96a2,
        roughness: 0.90,
        metalness: 0.05,
      }),
      stadiumWall: new THREE.MeshStandardMaterial({
        color: 0xdbe2ea,
        roughness: 0.78,
        metalness: 0.08,
      }),
      stadiumAccent: new THREE.MeshStandardMaterial({
        color: 0x162f59,
        roughness: 0.55,
        metalness: 0.2,
      }),
      darkMetal: new THREE.MeshStandardMaterial({
        color: 0x27303f,
        roughness: 0.48,
        metalness: 0.68,
      }),
      roof: new THREE.MeshStandardMaterial({
        color: 0xe8edf3,
        roughness: 0.45,
        metalness: 0.25,
      }),
      suiteGlass: new THREE.MeshPhysicalMaterial({
        color: 0x0f2544,
        roughness: 0.08,
        metalness: 0.35,
        clearcoat: 1.0,
      }),
      fasciaBanner: new THREE.MeshBasicMaterial({ map: fasciaTex }),
    };

    for (const k in mats) this._disposables.materials.push(mats[k]);

    // 5) Build Banked Track, Apron, Embankment, Start/Finish & Grid Boxes
    const sSamples = buildTrackSamples();
    const trackD = [];
    for (let j = 0; j <= 8; j++) trackD.push(TRACK.innerEdge + (TRACK.width * j) / 8);

    const trackMesh = new THREE.Mesh(
      buildRibbonTrack(sSamples, trackD, TRACK.length / 132, true, 0, false),
      mats.asphalt
    );
    trackMesh.receiveShadow = true;
    this._root.add(trackMesh);

    const apronD = [TRACK.innerEdge - TRACK.apronWidth, TRACK.innerEdge - TRACK.apronWidth * 0.5, TRACK.innerEdge];
    const apronMesh = new THREE.Mesh(
      buildRibbonTrack(sSamples, apronD, TRACK.length / 198, false, 0, true),
      mats.apron
    );
    apronMesh.receiveShadow = true;
    this._root.add(apronMesh);

    const embMesh = new THREE.Mesh(buildOuterEmbankment(sSamples), mats.embankment);
    embMesh.receiveShadow = true;
    this._root.add(embMesh);

    const sfMesh = new THREE.Mesh(buildStartFinishStrip(), mats.startFinish);
    sfMesh.receiveShadow = true;
    this._root.add(sfMesh);

    const gridMesh = new THREE.Mesh(buildGridBoxesGeometry(), mats.gridPaint);
    this._root.add(gridMesh);

    // 6) Outer Ground & Infield Grass
    const outerGroundGeo = new THREE.PlaneGeometry(3900, 3900);
    outerGroundGeo.rotateX(-Math.PI / 2);
    outerGroundGeo.translate(0, -0.06, 0);
    const outerGround = new THREE.Mesh(outerGroundGeo, mats.grass);
    outerGround.receiveShadow = true;
    this._root.add(outerGround);

    const infieldGrass = new THREE.Mesh(buildInfieldGrassGeometry(), mats.grass);
    infieldGrass.receiveShadow = true;
    this._root.add(infieldGrass);

    // 7) SAFER Barrier, Inside Wall & Catch Fence + Instanced Fence Posts
    const saferMesh = new THREE.Mesh(buildSaferBarrier(sSamples), mats.saferWall);
    saferMesh.castShadow = true;
    saferMesh.receiveShadow = true;
    this._root.add(saferMesh);

    const insideWallMesh = new THREE.Mesh(buildInsideWall(sSamples), mats.insideWall);
    insideWallMesh.receiveShadow = true;
    this._root.add(insideWallMesh);

    const catchFenceMesh = new THREE.Mesh(buildCatchFenceMesh(sSamples), mats.catchFence);
    this._root.add(catchFenceMesh);

    const fencePosts = buildCatchFencePosts(mats.fencePost);
    this._root.add(fencePosts);

    // 8) Infield Complex (Pit Road, Garages, Haulers, Painted Infield Logo)
    const infield = buildInfieldComplex(mats, maxAniso);
    this._root.add(infield.group);
    this._disposables.textures.push(...infield.extraTextures);
    this._disposables.materials.push(...infield.extraMaterials);

    // 9) Massive Multi-Tier Grandstands + Cheering Crowd + Flashbulbs
    const stands = buildGrandstandsAndCollectSeats(mats);
    this._root.add(stands.group);

    const crowd = buildCheeringCrowd(stands.seatSlots, fogDensity);
    this._crowdMesh = crowd.crowdMesh;
    this._crowdMat = crowd.crowdMat;
    this._crowdMax = crowd.crowdMax;
    this._flashPoints = crowd.flashPoints;
    this._flashMat = crowd.flashMat;
    this._root.add(this._crowdMesh);
    this._root.add(this._flashPoints);
    this._disposables.materials.push(this._crowdMat, this._flashMat);

    // 10) Scoring Pylon Tower & Start/Finish Gantry + Animated Flag
    const pylon = buildScoringPylon(mats, maxAniso);
    this._drawStandings = pylon.drawStandings;
    this._root.add(pylon.group);
    this._disposables.textures.push(pylon.tex);
    this._disposables.materials.push(pylon.screenMat);

    const gantry = buildStartGantryAndFlag(mats, maxAniso);
    this._flagMat = gantry.flagMat;
    this._flagLedMat = gantry.ledMat;
    this._flagMesh = gantry.flagMesh;
    this._root.add(gantry.group);
    this._disposables.textures.push(...gantry.extraTextures);
    this._disposables.materials.push(...gantry.extraMaterials);

    // 11) Light Towers, Distant Hills/Skyline, Parking Lots & Trees
    const towers = buildLightTowers(mats);
    this._root.add(towers.group);
    this._disposables.materials.push(...towers.extraMaterials);

    const horizon = buildDistantHorizon();
    this._root.add(horizon.group);
    this._disposables.materials.push(...horizon.extraMaterials);

    const outer = buildParkingLotsAndTrees(mats);
    this._root.add(outer.group);
    this._disposables.materials.push(...outer.extraMaterials);

    // 12) 2027 Glowing LED SAFER-Barrier Perimeter Light Strip (1 draw call!)
    const ledStrip = buildLedTrackStrip();
    this._ledStripMat = ledStrip.mat;
    this._root.add(ledStrip.mesh);
    this._disposables.materials.push(ledStrip.mat);

    // State for zero-allocation updates
    this._pendingStandings = null;
    this._standingsDirty = false;
    this._lastPylonRedraw = -10;
    this._lastFlag = '';
    this._smoothExcitement = 0.35;
    this._atmosphere = 'sunset2027';

    // Apply initial 2027 Sunset AAA atmosphere & quality settings
    this.setAtmosphere(this._atmosphere);
    this.setQuality(this._quality);
    scene.add(this._root);
  }

  setAtmosphere(mode = 'sunset2027') {
    this._atmosphere = mode;
    const modeIdx = mode === 'night2027' ? 2 : (mode === 'daylight' ? 0 : 1);
    this._skyMat.uniforms.uMode.value = modeIdx;

    if (modeIdx === 1) {
      // 2027 Golden-Hour Sunset (Dramatic AAA Forza/GT7 lighting!)
      const sunDir = new THREE.Vector3(0.82, 0.22, -0.52).normalize();
      this._skyMat.uniforms.uSunDir.value.copy(sunDir);
      this._sunLight.color.setHex(0xffa458);
      this._sunLight.intensity = 2.85;
      this._sunLight.position.copy(sunDir).multiplyScalar(180);
      this._hemiLight.color.setHex(0xc48be8);
      this._hemiLight.groundColor.setHex(0x3a2a24);
      this._hemiLight.intensity = 0.92;
      this._fillLight.color.setHex(0x38bdf8);
      this._fillLight.intensity = 0.65;
      this._fog.color.setHex(0xc97b5d);
      this._scene.background.setHex(0xc97b5d);
      this._crowdMat.uniforms.uFogColor.value.setHex(0xc97b5d);
      if (this._ledStripMat) {
        this._ledStripMat.color.setHex(0x00f0ff);
        this._ledStripMat.visible = true;
      }
    } else if (modeIdx === 2) {
      // 2027 Neon Night Speedway
      const moonDir = new THREE.Vector3(-0.4, 0.65, -0.6).normalize();
      this._skyMat.uniforms.uSunDir.value.copy(moonDir);
      this._sunLight.color.setHex(0xb8dcff);
      this._sunLight.intensity = 1.65;
      this._sunLight.position.copy(moonDir).multiplyScalar(180);
      this._hemiLight.color.setHex(0x38bdf8);
      this._hemiLight.groundColor.setHex(0x111827);
      this._hemiLight.intensity = 0.78;
      this._fillLight.color.setHex(0xe879f9);
      this._fillLight.intensity = 0.55;
      this._fog.color.setHex(0x0f1a2e);
      this._scene.background.setHex(0x0f1a2e);
      this._crowdMat.uniforms.uFogColor.value.setHex(0x0f1a2e);
      if (this._ledStripMat) {
        this._ledStripMat.color.setHex(0x00ffff);
        this._ledStripMat.visible = true;
      }
    } else {
      // Photorealistic Daytona Broadcast Daylight (Crisp natural sun + clean concrete SAFER wall!)
      const daySun = new THREE.Vector3(0.58, 0.72, 0.38).normalize();
      this._skyMat.uniforms.uSunDir.value.copy(daySun);
      this._sunLight.color.setHex(0xfff7ea);
      this._sunLight.intensity = 2.85;
      this._sunLight.position.copy(daySun).multiplyScalar(180);
      this._hemiLight.color.setHex(0xb8dcff);
      this._hemiLight.groundColor.setHex(0x3e4738);
      this._hemiLight.intensity = 1.05;
      this._fillLight.color.setHex(0x9bc4f2);
      this._fillLight.intensity = 0.48;
      this._fog.color.setHex(0xcbe0f5);
      this._scene.background.setHex(0xcbe0f5);
      this._crowdMat.uniforms.uFogColor.value.setHex(0xcbe0f5);
      // Hide arcade neon LED strip in realistic broadcast daylight!
      if (this._ledStripMat) this._ledStripMat.visible = false;
    }

    if (this._renderer) {
      if (this._envRT) this._envRT.dispose();
      this._envRT = buildProceduralEnvMap(this._renderer, modeIdx);
      this._scene.environment = this._envRT.texture;
    }
  }

  _computeFogDensity(drawDistance) {
    const d = Math.max(500, drawDistance || 2400);
    // Keep track & grandstands crisp while giving distant hills natural aerial perspective
    return Math.min(0.00075, Math.max(0.00024, 0.78 / d));
  }

  setStandings(rows) {
    this._pendingStandings = rows;
    this._standingsDirty = true;
  }

  setQuality(quality) {
    if (!quality) return;
    this._quality = { ...this._quality, ...quality };
    const q = this._quality;

    // 1) Crowd density scales active instanced spectator count (uniformly across all stands)
    const density = Math.max(0.08, Math.min(1.0, q.crowdDensity ?? 1.0));
    this._crowdMesh.count = Math.max(1, Math.floor(this._crowdMax * density));
    this._flashPoints.visible = density >= 0.25;

    // 2) Shadows & shadow map resolution
    const wantShadows = !!q.shadows;
    this._sunLight.castShadow = wantShadows;
    if (this._renderer && this._renderer.shadowMap) {
      this._renderer.shadowMap.enabled = wantShadows;
    }
    const targetSize = q.shadowMapSize || 2048;
    if (wantShadows && this._sunLight.shadow.mapSize.x !== targetSize) {
      this._sunLight.shadow.mapSize.set(targetSize, targetSize);
      if (this._sunLight.shadow.map) {
        this._sunLight.shadow.map.dispose();
        this._sunLight.shadow.map = null;
      }
    }

    // 3) Atmospheric fog density matched to drawDistance
    const fd = this._computeFogDensity(q.drawDistance);
    this._fog.density = fd;
    this._crowdMat.uniforms.uFogDensity.value = fd;
  }

  update(dt, time, info) {
    const t = typeof time === 'number' ? time : 0;
    const stepDt = dt > 0 && dt < 0.25 ? dt : 0.016;
    const inf = info || {};

    // 1) Smooth excitement level for crowd energy & flashbulbs
    const targetEx = Math.max(0, Math.min(1, inf.excitement ?? 0.35));
    this._smoothExcitement += (targetEx - this._smoothExcitement) * Math.min(1, stepDt * 3.0);

    this._skyMat.uniforms.uTime.value = t;
    if (this._skyMesh && inf.cameraPos) {
      this._skyMesh.position.copy(inf.cameraPos);
    }
    this._crowdMat.uniforms.uTime.value = t;
    this._crowdMat.uniforms.uExcitement.value = this._smoothExcitement;
    this._flashMat.uniforms.uTime.value = t;
    this._flashMat.uniforms.uExcitement.value = this._smoothExcitement;

    // 2) Animated Start/Finish Flag & Gantry Flag LEDs
    this._flagMat.uniforms.uTime.value = t;
    const flag = inf.flag || 'none';
    if (flag !== this._lastFlag) {
      this._lastFlag = flag;
      const uCol = this._flagMat.uniforms.uColor.value;
      const uChk = this._flagMat.uniforms.uUseChecker;
      if (flag === 'green') {
        this._flagMesh.visible = true;
        uChk.value = 0.0;
        uCol.setHex(0x16a34a);
        this._flagLedMat.color.setHex(0x22c55e);
        if (this._ledStripMat) this._ledStripMat.color.setHex(0x00f0ff);
      } else if (flag === 'yellow') {
        this._flagMesh.visible = true;
        uChk.value = 0.0;
        uCol.setHex(0xfacc15);
        this._flagLedMat.color.setHex(0xfacc15);
        if (this._ledStripMat) this._ledStripMat.color.setHex(0xfacc15);
      } else if (flag === 'white') {
        this._flagMesh.visible = true;
        uChk.value = 0.0;
        uCol.setHex(0xf8fafc);
        this._flagLedMat.color.setHex(0xf8fafc);
        if (this._ledStripMat) this._ledStripMat.color.setHex(0xffffff);
      } else if (flag === 'checkered') {
        this._flagMesh.visible = true;
        uChk.value = 1.0;
        uCol.setHex(0xffffff);
        if (this._ledStripMat) this._ledStripMat.color.setHex(0xfacc15);
        this._flagLedMat.color.setHex(0xffffff);
      } else {
        this._flagMesh.visible = false;
        uChk.value = 0.0;
        this._flagLedMat.color.setHex(0xef4444);
      }
    }

    // 3) Throttled Scoring Pylon redraw (<= 2 Hz -> every 0.5 s max)
    if (this._standingsDirty && (t - this._lastPylonRedraw >= 0.5 || this._lastPylonRedraw < 0)) {
      this._standingsDirty = false;
      this._lastPylonRedraw = t;
      this._drawStandings(this._pendingStandings);
    }

    // 4) Follow info.focusPos with tight sun shadow frustum (snapped to reduce shimmer)
    if (this._sunLight.castShadow && inf.focusPos) {
      const fx = Math.round(inf.focusPos.x * 0.5) * 2.0;
      const fy = Math.round(inf.focusPos.y * 0.5) * 2.0;
      const fz = Math.round(inf.focusPos.z * 0.5) * 2.0;
      this._sunLight.target.position.set(fx, fy, fz);
      const sd = this._skyMat.uniforms.uSunDir.value;
      this._sunLight.position.set(
        fx + sd.x * 180,
        fy + Math.max(0.28, sd.y) * 180,
        fz + sd.z * 180
      );
      this._sunLight.target.updateMatrixWorld();
    }
  }

  dispose() {
    this._scene.remove(this._root);
    this._root.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
    });
    for (const m of this._disposables.materials) m.dispose();
    for (const t of this._disposables.textures) t.dispose();
    if (this._sunLight && this._sunLight.shadow && this._sunLight.shadow.map) {
      this._sunLight.shadow.map.dispose();
      this._sunLight.shadow.map = null;
    }
    if (this._envRT) {
      if (this._scene.environment === this._envRT.texture) {
        this._scene.environment = null;
      }
      this._envRT.dispose();
      this._envRT = null;
    }
    if (this._scene.fog === this._fog) {
      this._scene.fog = null;
    }
  }
}
