/**
 * physics.js — Stock-car rigid-body & tyre dynamics for Oval Thunder.
 *
 * Planar rigid-body (x, z, yaw + velocities) constrained to the analytic track surface
 * from track.js, stepped at fixed dt = 1/120 s with zero per-step heap allocations.
 *
 * Conventions (SPEC.md):
 *   - Local car axes: +Z forward, +Y up, +X driver's LEFT.
 *   - Heading yaw about world +Y: forward = (sin yaw, 0, cos yaw), left = (cos yaw, 0, -sin yaw).
 *   - Positive steer = turn LEFT (+yaw rate).
 */

import * as THREE from './vendor/three.module.js';
import {
  TRACK,
  project,
  surfaceHeight,
  surfaceNormal,
  curvatureAt,
  centerAt,
  worldFromTrack,
  gridSlot,
  deltaS,
  wrapS,
} from './track.js';

const G = 9.81;
const RAD_TO_RPM = 60 / (2 * Math.PI);

export const CAR_PARAMS = Object.freeze({
  mass: 1550,
  Iz: 2850,
  length: 5.1,
  width: 1.95,
  height: 1.30,
  halfLen: 2.55,
  halfWidth: 0.975,
  lf: 1.34,             // CG to front axle (wheelbase = 2.79 m, ~52% front weight)
  lr: 1.45,             // CG to rear axle
  trackWidth: 1.60,
  hCg: 0.48,
  rWheel: 0.34,
  rho: 1.225,
  CdA: 1.04,            // ~322 km/h (200 mph) unassisted; ~336 km/h (209 mph) in full draft
  ClA: 1.30,            // ~6150 N downforce at 89 m/s
  crr: 0.013,
  gears: [2.65, 1.78, 1.30, 1.00],
  finalDrive: 3.42,
  drivetrainEff: 0.93,
  idleRpm: 1100,
  revLimit: 9000,
  shiftUpRpm: 8650,
  shiftDownRpm: 5600,
  maxBrakeForce: 18500, // ~1.3 g braking from speed
  brakeBiasFront: 0.60,
  mu0: 1.38,            // planted racing-slick lateral grip at static 1g wheel load
  longGripRatio: 1.28,  // longitudinal grip multiplier vs lateral
  loadSens: 0.16,       // realistic racing slick vertical load sensitivity
  pacejkaB: 13.5,       // crisp turn-in bite (no mushy ice feel)
  pacejkaC: 1.28,       // progressive peak without violent snap dropoff
  pacejkaE: -0.20,
  frontGrip: 1.00,
  rearGrip: 1.07,       // planted rear end under power & through high-speed banking
  wallRestitution: 0.20,
  carRestitution: 0.25,
  carFriction: 0.35,
});

// Preallocated module-level scratch objects (zero per-step GC allocations)
const _proj = { s: 0, d: 0 };
const _proj2 = { s: 0, d: 0 };
const _center = { x: 0, z: 0, tx: 1, tz: 0, nx: 0, nz: 1, seg: 0 };
const _center2 = { x: 0, z: 0, tx: 1, tz: 0, nx: 0, nz: 1, seg: 0 };
const _norm = { x: 0, y: 1, z: 0 };
const _worldPt = { x: 0, y: 0, z: 0 };
const _vFwd = new THREE.Vector3();
const _vLeft = new THREE.Vector3();
const _vUp = new THREE.Vector3();
const _mBasis = new THREE.Matrix4();
const _qSurf = new THREE.Quaternion();
const _qDriftYaw = new THREE.Quaternion();
const _qPitch = new THREE.Quaternion();
const _qRoll = new THREE.Quaternion();
const _axisX = new THREE.Vector3(1, 0, 0);
const _axisY = new THREE.Vector3(0, 1, 0);
const _axisZ = new THREE.Vector3(0, 0, 1);

// Scratch state for OBB SAT collision solver
const _sat = {
  hit: false,
  pen: 0,
  nx: 0,
  nz: 0,
  cx: 0,
  cz: 0,
};
const _axesX = new Float64Array(4);
const _axesZ = new Float64Array(4);
const _cX = new Float64Array(4);
const _cZ = new Float64Array(4);

/**
 * Pushrod V8 stock-car crank torque curve (N·m) vs RPM.
 * Peaks around ~680 N·m at 6800 rpm and ~510 kW (~685 hp crank / ~475 kW wheel) at 8350 rpm.
 */
function engineTorque(rpm) {
  if (rpm < 1100) return 420;
  if (rpm <= 6800) {
    const t = (rpm - 1100) / 5700;
    return 420 + 260 * (1 - Math.pow(1 - t, 1.7));
  }
  if (rpm <= 8500) {
    const t = (rpm - 6800) / 1700;
    return 680 - 85 * Math.pow(t, 1.35);
  }
  if (rpm <= 9100) {
    const t = (rpm - 8500) / 600;
    const base = 595 - 50 * t;
    if (rpm > 8920) {
      const lim = Math.max(0, 1 - (rpm - 8920) / 180);
      return base * lim;
    }
    return base;
  }
  return 0;
}

/** Load-sensitive tyre friction coefficient for a single wheel normal load Fz. */
function muEff(fz, surfaceGrip, p) {
  const fzRef = 0.25 * p.mass * G;
  const fzClamped = fz > 300 ? fz : 300;
  return surfaceGrip * p.mu0 * Math.pow(fzClamped / fzRef, -p.loadSens);
}

/** Simplified Pacejka Magic Formula normalized lateral force (-1..1). */
function pacejkaNorm(alpha, p) {
  const Ba = p.pacejkaB * alpha;
  return Math.sin(p.pacejkaC * Math.atan(Ba - p.pacejkaE * (Ba - Math.atan(Ba))));
}

/** Speed-sensitive max front-wheel steer angle (rad) — tight precision at 180-200 mph, full lock at low speed. */
export function maxSteerAngle(speed) {
  const s = Math.abs(speed);
  return 0.052 + 0.34 / (1 + Math.pow(s / 18, 1.85));
}

/**
 * Analytic max steady-state cornering speed (m/s) for a given track curvature (1/m),
 * banking angle (rad), and lateral offset d (m). Shared with ai.js so AI targets match physics.
 */
export function maxCornerSpeed(curvature, bank, d = 0, p = CAR_PARAMS) {
  if (curvature <= 1e-6) return 115;
  const rEff = Math.max(20, 1 / curvature + d);
  const sb = Math.sin(bank);
  const cb = Math.cos(bank);
  const m = p.mass;
  let lo = 20;
  let hi = 115;
  for (let i = 0; i < 20; i++) {
    const v = 0.5 * (lo + hi);
    const ac = (v * v) / rEff;
    const aLatReq = ac * cb - G * sb;
    const fDown = 0.5 * p.rho * p.ClA * v * v;
    const fzTotal = m * (G * cb + ac * sb) + fDown;
    const dfzLat = (0.5 * m * aLatReq * p.hCg) / p.trackWidth;
    const fzIn = Math.max(300, 0.25 * fzTotal - dfzLat);
    const fzOut = Math.max(300, 0.25 * fzTotal + dfzLat);
    const fLatMax =
      2 * (muEff(fzIn, 1, p) * fzIn + muEff(fzOut, 1, p) * fzOut) * p.frontGrip;
    if (m * aLatReq <= fLatMax * 0.96) lo = v;
    else hi = v;
  }
  return lo;
}

export class CarPhysics {
  constructor(opts = {}) {
    const { id = 0, s, d, yaw, x, z, params } = opts;
    this.id = id;
    this.params = params ? { ...CAR_PARAMS, ...params } : CAR_PARAMS;

    // Public state (Vector3 / Quaternion are also plain {x,y,z} / {x,y,z,w} compatible)
    this.pos = new THREE.Vector3();
    this.quat = new THREE.Quaternion();
    this.vel = new THREE.Vector3();
    this.yaw = 0;
    this.omega = 0;       // yaw rate (rad/s, + = turning left)
    this.speed = 0;       // signed forward speed (m/s)

    this.s = 0;
    this.d = 0;
    this.lap = 0;
    this.lapProgress = 0;

    this.rpm = this.params.idleRpm;
    this.gear = 1;
    this.throttle = 0;
    this.brake = 0;
    this.steer = 0;
    this.wheelSpin = 0;
    this.slip = 0;
    this.draft = 0;
    this.damage = 0;
    this.onTrack = true;
    this.wallHit = 0;
    this.carHit = 0;
    this.frozen = false;

    // Grounded Asphalt drift & nitro state
    this.nitro = 50;
    this.nitroMax = 100;
    this.isDrifting = false;
    this.isNitroActive = false;
    this.driftVisualYaw = 0;
    this.nitroJustActivated = false;

    // Anti-cheat infield grass trap state
    this.stuckInGrass = false;
    this.grassTimer = 0;
    this.lastTrackS = 0;

    // Internal smoothed / monotonic state
    this._unwrappedS = 0;
    this._axSmooth = 0;
    this._aySmooth = 0;
    this._pitch = 0;
    this._roll = 0;
    this._shiftTimer = 0;
    this._shiftCooldown = 0;
    this._slowTimer = 0;
    this._nxSmooth = 0;
    this._nySmooth = 1;
    this._nzSmooth = 0;

    // Determine initial spawn transform
    let initS, initD, initX, initZ, initYaw;
    if (s !== undefined && d !== undefined) {
      initS = wrapS(s);
      initD = d;
      worldFromTrack(initS, initD, _worldPt);
      initX = _worldPt.x;
      initZ = _worldPt.z;
      if (yaw !== undefined) {
        initYaw = yaw;
      } else {
        centerAt(initS, _center);
        initYaw = Math.atan2(_center.tx, _center.tz);
      }
    } else if (x !== undefined && z !== undefined) {
      initX = x;
      initZ = z;
      project(initX, initZ, _proj);
      initS = _proj.s;
      initD = _proj.d;
      if (yaw !== undefined) {
        initYaw = yaw;
      } else {
        centerAt(initS, _center);
        initYaw = Math.atan2(_center.tx, _center.tz);
      }
    } else {
      const slot = gridSlot(0);
      initS = slot.s;
      initD = slot.d;
      initX = slot.x;
      initZ = slot.z;
      initYaw = yaw !== undefined ? yaw : slot.yaw;
    }

    this.s = initS;
    this.d = initD;
    this.lastTrackS = initS;
    this._unwrappedS = initS;
    this.lap = 0;
    this.lapProgress = initS / TRACK.length;
    this.pos.set(initX, surfaceHeight(initS, initD), initZ);
    this.yaw = initYaw;
    this.onTrack = initD >= TRACK.innerEdge - TRACK.apronWidth && initD <= TRACK.outerEdge;

    surfaceNormal(initS, initD, _norm);
    this._nxSmooth = _norm.x;
    this._nySmooth = _norm.y;
    this._nzSmooth = _norm.z;
    this._updateQuaternion();
  }

  repair() {
    this.damage = 0;
    this._slowTimer = 0;
  }

  applyRocketHit() {
    this.damage = Math.min(1, this.damage + 0.36);
    this.vel.x *= 0.62;
    this.vel.z *= 0.62;
    this.speed *= 0.62;
    this.omega += (Math.random() < 0.5 ? -1 : 1) * 0.85;
    this._slowTimer = Math.max(this._slowTimer, 1.65);
    this.carHit = Math.max(this.carHit, 18);
  }

  freeze(flag) {
    this.frozen = !!flag;
    if (this.frozen) {
      this.vel.set(0, 0, 0);
      this.omega = 0;
      this.speed = 0;
      this.slip = 0;
      this.wallHit = 0;
      this.carHit = 0;
      this._axSmooth = 0;
      this._aySmooth = 0;
    }
  }

  setTransform({ x, z, yaw, speed = 0 }) {
    const prevS = this.s;
    project(x, z, _proj);
    const ds = deltaS(prevS, _proj.s);
    this._unwrappedS += ds;
    this.s = _proj.s;
    this.d = _proj.d;
    this.lapProgress = this._unwrappedS / TRACK.length;

    const y = surfaceHeight(this.s, this.d);
    this.pos.set(x, y, z);

    if (yaw !== undefined) {
      this.yaw = yaw;
    } else {
      centerAt(this.s, _center);
      this.yaw = Math.atan2(_center.tx, _center.tz);
    }

    const fx = Math.sin(this.yaw);
    const fz = Math.cos(this.yaw);
    this.vel.set(fx * speed, 0, fz * speed);
    this.speed = speed;
    this.omega = 0;
    this.slip = 0;
    this.wallHit = 0;
    this.carHit = 0;
    this.steer = 0;
    this._axSmooth = 0;
    this._aySmooth = 0;
    this._pitch = 0;
    this._roll = 0;
    this.isDrifting = false;
    this.isNitroActive = false;
    this.driftVisualYaw = 0;
    this.nitroJustActivated = false;
    this.stuckInGrass = false;
    this.grassTimer = 0;
    this.onTrack = this.d >= TRACK.innerEdge - TRACK.apronWidth && this.d <= TRACK.outerEdge;
    if (this.onTrack) this.lastTrackS = this.s;

    // Pick appropriate gear for reset speed
    const p = this.params;
    const absSpd = Math.abs(speed);
    this.gear = 1;
    for (let g = 1; g <= 4; g++) {
      const estRpm = (absSpd / p.rWheel) * RAD_TO_RPM * p.gears[g - 1] * p.finalDrive;
      if (estRpm <= p.shiftUpRpm || g === 4) {
        this.gear = g;
        this.rpm = Math.max(p.idleRpm, Math.min(p.revLimit, estRpm));
        break;
      }
    }

    surfaceNormal(this.s, this.d, _norm);
    this._nxSmooth = _norm.x;
    this._nySmooth = _norm.y;
    this._nzSmooth = _norm.z;
    this._updateQuaternion();
  }

  step(dt, input, others) {
    if (dt <= 0) return;
    if (dt > 0.05) dt = 0.05;

    const p = this.params;
    const m = p.mass;
    const wb = p.lf + p.lr;

    const inThrottle = input ? Math.max(0, Math.min(1, input.throttle || 0)) : 0;
    const inBrake = input ? Math.max(0, Math.min(1, input.brake || 0)) : 0;
    const inSteer = input ? Math.max(-1, Math.min(1, input.steer || 0)) : 0;
    const handbrake = !!(input && input.handbrake);
    const inNitro = !!(input && input.nitro);

    this.throttle = inThrottle;
    this.brake = inBrake;
    this.wallHit = 0;
    this.carHit = 0;
    this.nitroJustActivated = false;

    // Frozen on starting grid: stay planted, allow revving V8 engine & turning wheels visually
    if (this.frozen) {
      this.vel.set(0, 0, 0);
      this.omega = 0;
      this.speed = 0;
      this.slip = 0;
      this.draft = 0;
      const targetRev = p.idleRpm + inThrottle * 6600;
      this.rpm += (targetRev - this.rpm) * Math.min(1, dt * 10);
      this.steer += (inSteer - this.steer) * Math.min(1, dt * 8);
      this._pitch *= Math.max(0, 1 - dt * 10);
      this._roll *= Math.max(0, 1 - dt * 10);
      this._updateQuaternion();
      return;
    }

    // 1. Track projection & surface frame
    const prevS = this.s;
    const prevY = this.pos.y;
    project(this.pos.x, this.pos.z, _proj);
    this.s = _proj.s;
    this.d = _proj.d;

    const ds = deltaS(prevS, this.s);
    if (!this.stuckInGrass) {
      this._unwrappedS += ds;
      const curLapIdx = Math.floor(this._unwrappedS / TRACK.length);
      if (curLapIdx > this.lap) {
        this.lap = curLapIdx;
      }
      this.lapProgress = this._unwrappedS / TRACK.length;
    }

    centerAt(this.s, _center);
    surfaceNormal(this.s, this.d, _norm);
    const snx = _norm.x;
    const sny = _norm.y;
    const snz = _norm.z;
    const sinBank = Math.hypot(snx, snz);
    const k = curvatureAt(this.s);

    // 2. Car local horizontal basis: forward (+Z) and left (+X)
    const fx = Math.sin(this.yaw);
    const fz = Math.cos(this.yaw);
    const lx = Math.cos(this.yaw);
    const lz = -Math.sin(this.yaw);

    const vf = this.vel.x * fx + this.vel.z * fz;
    const vl = this.vel.x * lx + this.vel.z * lz;
    this.speed = vf;

    // 3. Surface properties (racing asphalt, flat apron, anti-cheat infield grass trap!)
    let surfGrip = 1.0;
    let crr = p.crr;
    let grassDrag = 0;
    if (this.d >= TRACK.innerEdge) {
      surfGrip = 1.0;
      crr = p.crr;
      this.onTrack = this.d <= TRACK.outerEdge;
    } else if (this.d >= TRACK.innerEdge - TRACK.apronWidth - 0.5) {
      surfGrip = 0.90;
      crr = 0.018;
      this.onTrack = true;
    } else {
      surfGrip = 0.52;
      crr = 0.095;
      grassDrag = 0.25;
      this.onTrack = false;
      this.stuckInGrass = true;
    }

    if (this.onTrack && !this.stuckInGrass) {
      this.lastTrackS = this.s;
    }

    // Anti-cheat: completely immobilize any car that steps onto the infield grass!
    if (this.stuckInGrass) {
      this.grassTimer += dt;
      this.isDrifting = false;
      this.isNitroActive = false;
      this.draft = 0;
      this.throttle = 0;
      this.brake = 1;
      const bog = Math.exp(-15 * dt);
      this.vel.x *= bog;
      this.vel.z *= bog;
      if (Math.hypot(this.vel.x, this.vel.z) < 0.4) {
        this.vel.x = 0;
        this.vel.z = 0;
      }
      this.omega *= Math.exp(-14 * dt);
      this.pos.x += this.vel.x * dt;
      this.pos.z += this.vel.z * dt;
      const newYGrass = surfaceHeight(this.s, this.d);
      this.vel.y = 0;
      this.pos.y = newYGrass;
      this.speed = this.vel.x * fx + this.vel.z * fz;
      this.rpm += (p.idleRpm - this.rpm) * Math.min(1, dt * 10);
      this.slip = 0;
      this.driftVisualYaw *= Math.exp(-10 * dt);
      this._pitch *= Math.exp(-10 * dt);
      this._roll *= Math.exp(-10 * dt);
      this._updateQuaternion();
      return;
    }

    // 4. Crisp Asphalt steering smoothing (responsive turn-in, fast recenter)
    let steerRate = 5.4 + 2.6 / (1 + Math.abs(vf) / 36);
    if (Math.abs(inSteer) < Math.abs(this.steer) || inSteer * this.steer < 0) {
      steerRate *= 1.65;
    }
    const steerDiff = inSteer - this.steer;
    const maxSteerStep = steerRate * dt;
    if (Math.abs(steerDiff) <= maxSteerStep) {
      this.steer = inSteer;
    } else {
      this.steer += steerDiff > 0 ? maxSteerStep : -maxSteerStep;
    }

    // 5. Aerodynamic drafting (slipstream + side draft)
    let draftTarget = 0;
    if (others && others.length > 0 && vf > 30) {
      const speedFactor = Math.min(1, Math.max(0, (vf - 30) / 32));
      for (let i = 0; i < others.length; i++) {
        const o = others[i];
        if (!o || o.id === this.id || !o.pos) continue;
        const dx = o.pos.x - this.pos.x;
        const dz = o.pos.z - this.pos.z;
        const distSq = dx * dx + dz * dz;
        if (distSq > 1225 || distSq < 4) continue; // > 35 m or overlapping

        const ahead = dx * fx + dz * fz;
        const lat = Math.abs(dx * lx + dz * lz);

        // Alignment check so cars going opposite way don't give draft
        const oYaw = o.yaw !== undefined ? o.yaw : this.yaw;
        const align = fx * Math.sin(oYaw) + fz * Math.cos(oYaw);
        if (align < 0.7) continue;

        // Rear slipstream cone (3..34 m ahead, peak 3..12 m)
        if (ahead > 2.5 && ahead < 34) {
          const coneHalfW = 1.85 + ahead * 0.085;
          if (lat < coneHalfW) {
            const longF =
              ahead <= 12
                ? Math.min(1, (ahead - 2.5) / 2.5)
                : Math.max(0, 1 - (ahead - 12) / 22);
            const latNorm = lat / coneHalfW;
            const latF = Math.cos(latNorm * 0.5 * Math.PI);
            const dVal = longF * latF * latF * speedFactor;
            if (dVal > draftTarget) draftTarget = dVal;
          }
        }

        // Side draft when pulling alongside the rear quarter
        if (ahead > -1.5 && ahead < 4.5 && lat >= 2.0 && lat < 4.2) {
          const sideVal = 0.16 * (1 - (lat - 2.0) / 2.2) * speedFactor;
          if (sideVal > draftTarget) draftTarget = sideVal;
        }
      }
    }
    this.draft += (Math.min(1, draftTarget) - this.draft) * Math.min(1, dt * 8);

    // 6. Grounded Asphalt Drift & Drift-to-Charge Nitro State Machine (with hysteresis)
    if (this._slowTimer > 0) this._slowTimer = Math.max(0, this._slowTimer - dt);
    const rocketSlowMult = this._slowTimer > 0 ? 0.50 : 1.0;

    const prevNitro = this.isNitroActive;
    const canActivateNitro = prevNitro ? this.nitro > 0.5 : this.nitro >= 10;
    this.isNitroActive = inNitro && canActivateNitro;

    if (this.isNitroActive) {
      // Asphalt rule: activating Nitro snaps cleanly out of drift!
      this.isDrifting = false;
      this.nitro = Math.max(0, this.nitro - 24 * dt);
      if (!prevNitro) this.nitroJustActivated = true;
    } else {
      const startDrift = handbrake && Math.abs(inSteer) > 0.08 && vf > 16;
      const keepDrift = this.isDrifting && handbrake && vf > 13.5;
      this.isDrifting = startDrift || keepDrift;

      // Charge Nitro from drifting (fast), slipstream drafting, and light racing trickle
      let nitroGain = 0;
      if (this.isDrifting) nitroGain += 24;
      if (this.draft > 0.22) nitroGain += 12 * this.draft;
      if (vf > 22 && this.onTrack) nitroGain += 2.2;
      this.nitro = Math.min(this.nitroMax, this.nitro + nitroGain * dt);
    }

    // 7. 4-speed gearbox, auto-shift & engine RPM (gives roaring V8 audio + shift lights)
    const effThrottle = this.isNitroActive ? 1.0 : inThrottle;
    this.throttle = effThrottle;

    if (this._shiftTimer > 0) this._shiftTimer = Math.max(0, this._shiftTimer - dt);
    if (this._shiftCooldown > 0) this._shiftCooldown = Math.max(0, this._shiftCooldown - dt);

    const gearRatio = p.gears[this.gear - 1] * p.finalDrive;
    const wheelRpm = Math.max(0, vf / p.rWheel) * RAD_TO_RPM;
    let targetRpm = Math.max(p.idleRpm, wheelRpm * gearRatio * (this.isNitroActive ? 1.05 : 1.0));
    if (this.gear === 1 && vf < 10 && effThrottle > 0.05) {
      const launchRpm = 2800 + effThrottle * 1800;
      if (launchRpm > targetRpm) targetRpm = launchRpm;
    }
    const clampedTargetRpm = Math.min(p.revLimit + (this.isNitroActive ? 250 : 120), targetRpm);
    this.rpm += (clampedTargetRpm - this.rpm) * Math.min(1, dt * 18);

    if (this._shiftCooldown <= 0) {
      if (this.gear < 4 && this.rpm > p.shiftUpRpm && effThrottle > 0.2) {
        this.gear += 1;
        this._shiftTimer = 0.07;
        this._shiftCooldown = 0.30;
      } else if (this.gear > 1 && this.rpm < p.shiftDownRpm + 450 * inBrake) {
        this.gear -= 1;
        this._shiftTimer = 0.05;
        this._shiftCooldown = 0.30;
      }
    }

    // 8. Grounded Asphalt Drive, Steering & Frame-Rate-Independent Lateral Grip
    const prevVx = this.vel.x;
    const prevVz = this.vel.z;

    const surfMaxMult = this.d >= TRACK.innerEdge ? 1.0 : (this.d >= TRACK.innerEdge - TRACK.apronWidth ? 0.96 : 0.62);
    const dmgSpeedMult = 1 - 0.09 * this.damage;
    // ~90 m/s (201 mph) unassisted, ~216 mph in full draft, ~248 mph on Nitro!
    const baseMaxSpeed = 90.0 * (1 + 0.075 * this.draft) * surfMaxMult * dmgSpeedMult * rocketSlowMult;
    const targetMaxSpeed = this.isNitroActive ? baseMaxSpeed * 1.24 : baseMaxSpeed;

    // Direct Asphalt steering: nimble at low speed, super-planted at 200 mph, +45% turn authority while drifting
    const steerSpeedFactor = Math.min(1, Math.abs(vf) / 7.5);
    const baseTurnRate = 0.64 + 0.92 / (1 + Math.pow(Math.abs(vf) / 28, 1.4));
    const turnRate = this.isDrifting ? baseTurnRate * 1.45 : baseTurnRate;
    const dirSign = vf < -0.5 ? -1 : 1;
    const targetOmega = this.steer * turnRate * steerSpeedFactor * dirSign;
    this.omega += (targetOmega - this.omega) * (1 - Math.exp(-16 * dt));

    if (Math.abs(vf) < 0.8) {
      this.omega *= Math.exp(-10 * dt);
    }
    if (this.omega > 5) this.omega = 5;
    else if (this.omega < -5) this.omega = -5;

    // Update heading yaw first so lateral friction bends velocity cleanly into the turn
    this.yaw += this.omega * dt;
    if (this.yaw > Math.PI) this.yaw -= 2 * Math.PI;
    else if (this.yaw <= -Math.PI) this.yaw += 2 * Math.PI;

    const fxNew = Math.sin(this.yaw);
    const fzNew = Math.cos(this.yaw);
    const lxNew = Math.cos(this.yaw);
    const lzNew = -Math.sin(this.yaw);

    // Project current velocity into updated car frame
    const vfCur = this.vel.x * fxNew + this.vel.z * fzNew;
    const vlCur = this.vel.x * lxNew + this.vel.z * lzNew;

    // Longitudinal acceleration (checking forward speed vfCur, NOT total velocity magnitude!)
    let axCmd = 0;
    if (effThrottle > 0.02) {
      if (vfCur < targetMaxSpeed) {
        const ratio = Math.max(0, vfCur / Math.max(10, targetMaxSpeed));
        const baseAccel = this.isNitroActive ? 45.0 : 25.0;
        const accelCurve = this.isNitroActive
          ? (1.05 - 0.35 * ratio)
          : (1.18 - 0.68 * ratio * ratio);
        axCmd += effThrottle * baseAccel * Math.max(0.24, accelCurve) * rocketSlowMult;
      } else {
        // Smooth bleed-down back to base max speed when Nitro ends
        axCmd -= (vfCur - targetMaxSpeed) * 2.4;
      }
    }

    if (inBrake > 0.02 && !this.isNitroActive) {
      if (vfCur > 0.8) {
        axCmd -= inBrake * 42.0;
      } else if (vfCur > -14.0) {
        axCmd -= inBrake * 18.0;
      }
    }

    // Light drift drag & off-throttle coasting drag
    if (this.isDrifting) {
      axCmd -= 3.6;
    }
    if (effThrottle <= 0.02 && inBrake <= 0.02) {
      if (Math.abs(vfCur) > 0.25) {
        axCmd -= Math.sign(vfCur) * (2.0 + 0.055 * Math.abs(vfCur));
      } else {
        axCmd -= vfCur * 10;
      }
    }
    if (!this.onTrack && Math.abs(vfCur) > 1.0) {
      axCmd -= Math.sign(vfCur) * 7.5;
    }

    let vfNext = vfCur + axCmd * dt;
    // Prevent forward braking from overshooting instantly into reverse while throttle is held
    if (vfCur > 0.1 && vfNext < 0 && effThrottle > 0.05) vfNext = 0;

    // Exponential lateral grip: rock-solid zero-slip grip normally, controlled Asphalt power-slide when drifting!
    const latDamp = (this.isDrifting ? 3.2 : 12.5) * surfGrip;
    const vlNext = vlCur * Math.exp(-latDamp * dt);

    this.vel.x = vfNext * fxNew + vlNext * lxNew;
    this.vel.z = vfNext * fzNew + vlNext * lzNew;

    // Gentle gravity pull down steep banking only when creeping very slowly (< 12 m/s)
    if (sinBank > 0.08 && Math.abs(vfNext) < 12) {
      const slowScale = (1 - Math.abs(vfNext) / 12) * 2.2;
      this.vel.x += snx * slowScale * dt;
      this.vel.z += snz * slowScale * dt;
    }

    const axW = (this.vel.x - prevVx) / dt;
    const azW = (this.vel.z - prevVz) / dt;

    this.pos.x += this.vel.x * dt;
    this.pos.z += this.vel.z * dt;

    // 15. Outer SAFER barrier collision (d > TRACK.outerEdge - halfWidth)
    const dWall = TRACK.outerEdge - p.halfWidth;
    project(this.pos.x, this.pos.z, _proj2);
    if (_proj2.d > dWall) {
      centerAt(_proj2.s, _center2);
      const pen = _proj2.d - dWall;
      this.pos.x -= _center2.nx * pen;
      this.pos.z -= _center2.nz * pen;

      const vOut = this.vel.x * _center2.nx + this.vel.z * _center2.nz;
      if (vOut > 0) {
        this.wallHit = vOut;
        const bounce = (1 + p.wallRestitution) * vOut;
        this.vel.x -= bounce * _center2.nx;
        this.vel.z -= bounce * _center2.nz;

        // Scrub tangential speed proportional to impact angle / normal velocity
        const vTan = this.vel.x * _center2.tx + this.vel.z * _center2.tz;
        const scrub = Math.min(Math.abs(vTan), 0.35 * vOut + 0.04 * Math.abs(vTan) * dt * 60);
        if (vTan !== 0) {
          const sgn = vTan > 0 ? 1 : -1;
          this.vel.x -= sgn * scrub * _center2.tx;
          this.vel.z -= sgn * scrub * _center2.tz;
        }

        // Damp yaw rate and gently align off the barrier if grazing hard
        this.omega *= 0.5;
        if (vOut > 2.5) {
          this.damage = Math.min(1, this.damage + (vOut - 2.5) * 0.018);
        }
      } else {
        // Continuous wall-rubbing friction
        const vTan = this.vel.x * _center2.tx + this.vel.z * _center2.tz;
        const rub = Math.min(Math.abs(vTan), 0.25 * Math.abs(vTan) * dt);
        if (vTan !== 0) {
          const sgn = vTan > 0 ? 1 : -1;
          this.vel.x -= sgn * rub * _center2.tx;
          this.vel.z -= sgn * rub * _center2.tz;
        }
      }
      // Refresh projected coords after wall pushback
      project(this.pos.x, this.pos.z, _proj2);
    }

    // 16. Update final s, d, height, wheelSpin, slip, suspension attitude & quaternion
    const dsPost = deltaS(this.s, _proj2.s);
    this._unwrappedS += dsPost;
    this.s = _proj2.s;
    this.d = _proj2.d;
    const postLapIdx = Math.floor(this._unwrappedS / TRACK.length);
    if (postLapIdx > this.lap) {
      this.lap = postLapIdx;
    }
    this.lapProgress = this._unwrappedS / TRACK.length;

    const newY = surfaceHeight(this.s, this.d);
    this.vel.y = (newY - prevY) / dt;
    this.pos.y = newY;

    const fxPost = Math.sin(this.yaw);
    const fzPost = Math.cos(this.yaw);
    const lxPost = Math.cos(this.yaw);
    const lzPost = -Math.sin(this.yaw);
    this.speed = this.vel.x * fxPost + this.vel.z * fzPost;
    const vlPost = this.vel.x * lxPost + this.vel.z * lzPost;
    this.wheelSpin += (this.speed / p.rWheel) * dt;

    // Smooth body-frame accelerations for weight transfer & visual pitch/roll
    const axBody = axW * fxPost + azW * fzPost;
    const ayBody = axW * lxPost + azW * lzPost;
    const alphaAccel = Math.min(1, dt * 14);
    this._axSmooth += (axBody - this._axSmooth) * alphaAccel;
    this._aySmooth += (ayBody - this._aySmooth) * alphaAccel;

    // Tyre slide intensity 0..1 (lights up tyre squeal & drift smoke during drifts!)
    const slipRatio = Math.abs(vlPost) / Math.max(12, Math.abs(this.speed));
    const latNorm = Math.max(0, Math.min(1, (slipRatio - 0.08) / 0.24));
    this.slip = this.isDrifting ? Math.max(0.85, latNorm) : latNorm;

    // Visual drift tail-kick yaw (~23 deg outward on drift, smoothly recentered — 100% grounded!)
    const targetDriftYaw = this.isDrifting ? this.steer * 0.40 : 0;
    this.driftVisualYaw += (targetDriftYaw - this.driftVisualYaw) * (1 - Math.exp(-8.5 * dt));

    // Visual suspension pitch (+X = nose down on brake, -X = nose up on accel/Nitro)
    // and roll (+Z = lean right / left side up in a left turn)
    const targetPitch = Math.max(-0.055, Math.min(0.055, -this._axSmooth * 0.0028));
    const targetRoll = Math.max(-0.065, Math.min(0.065, this._aySmooth * 0.0020));
    const suspLerp = Math.min(1, dt * 12);
    this._pitch += (targetPitch - this._pitch) * suspLerp;
    this._roll += (targetRoll - this._roll) * suspLerp;

    // Smooth surface normal slightly so crossing the apron seam never visually pops
    surfaceNormal(this.s, this.d, _norm);
    const nLerp = Math.min(1, dt * 26);
    this._nxSmooth += (_norm.x - this._nxSmooth) * nLerp;
    this._nySmooth += (_norm.y - this._nySmooth) * nLerp;
    this._nzSmooth += (_norm.z - this._nzSmooth) * nLerp;
    const nInv = 1 / Math.hypot(this._nxSmooth, this._nySmooth, this._nzSmooth);
    this._nxSmooth *= nInv;
    this._nySmooth *= nInv;
    this._nzSmooth *= nInv;

    this._updateQuaternion();
  }

  _updateQuaternion() {
    // Up = smoothed track surface normal
    _vUp.set(this._nxSmooth, this._nySmooth, this._nzSmooth);

    // Project horizontal heading onto surface tangent plane -> local +Z (forward)
    const hx = Math.sin(this.yaw);
    const hz = Math.cos(this.yaw);
    const dot = hx * _vUp.x + hz * _vUp.z;
    _vFwd.set(hx - dot * _vUp.x, -dot * _vUp.y, hz - dot * _vUp.z).normalize();

    // Right-handed local +X (driver's left) = Up x Forward
    _vLeft.crossVectors(_vUp, _vFwd).normalize();

    _mBasis.makeBasis(_vLeft, _vUp, _vFwd);
    _qSurf.setFromRotationMatrix(_mBasis);

    // Apply grounded visual drift tail-kick yaw + suspension pitch & roll in car local frame
    _qDriftYaw.setFromAxisAngle(_axisY, this.driftVisualYaw);
    _qPitch.setFromAxisAngle(_axisX, this._pitch);
    _qRoll.setFromAxisAngle(_axisZ, this._roll);
    this.quat.copy(_qSurf).multiply(_qDriftYaw).multiply(_qPitch).multiply(_qRoll);
  }
}

/**
 * 2D OBB vs OBB Separating Axis Theorem test in XZ plane.
 * Populates module-level `_sat` with { hit, pen, nx, nz, cx, cz } (normal points A -> B).
 */
function testOBB(ax, az, aYaw, bx, bz, bYaw, hx, hz) {
  const aFx = Math.sin(aYaw);
  const aFz = Math.cos(aYaw);
  const aLx = aFz;
  const aLz = -aFx;

  const bFx = Math.sin(bYaw);
  const bFz = Math.cos(bYaw);
  const bLx = bFz;
  const bLz = -bFx;

  const dx = bx - ax;
  const dz = bz - az;

  _axesX[0] = aLx; _axesZ[0] = aLz;
  _axesX[1] = aFx; _axesZ[1] = aFz;
  _axesX[2] = bLx; _axesZ[2] = bLz;
  _axesX[3] = bFx; _axesZ[3] = bFz;

  let minPen = Infinity;
  let bestAxis = 0;

  for (let i = 0; i < 4; i++) {
    const ux = _axesX[i];
    const uz = _axesZ[i];
    const rA = hx * Math.abs(aLx * ux + aLz * uz) + hz * Math.abs(aFx * ux + aFz * uz);
    const rB = hx * Math.abs(bLx * ux + bLz * uz) + hz * Math.abs(bFx * ux + bFz * uz);
    const dist = Math.abs(dx * ux + dz * uz);
    const pen = rA + rB - dist;
    if (pen <= 0) {
      _sat.hit = false;
      return false;
    }
    if (pen < minPen) {
      minPen = pen;
      bestAxis = i;
    }
  }

  let nx = _axesX[bestAxis];
  let nz = _axesZ[bestAxis];
  if (dx * nx + dz * nz < 0) {
    nx = -nx;
    nz = -nz;
  }

  // Contact point: average deepest corner(s) of incident box (handles parallel side-rubbing cleanly)
  let cx = 0;
  let cz = 0;
  if (bestAxis < 2) {
    // A is reference, B is incident -> corners of B with minimum projection along +n
    _cX[0] = bx + bLx * hx + bFx * hz; _cZ[0] = bz + bLz * hx + bFz * hz;
    _cX[1] = bx - bLx * hx + bFx * hz; _cZ[1] = bz - bLz * hx + bFz * hz;
    _cX[2] = bx + bLx * hx - bFx * hz; _cZ[2] = bz + bLz * hx - bFz * hz;
    _cX[3] = bx - bLx * hx - bFx * hz; _cZ[3] = bz - bLz * hx - bFz * hz;
    let bestProj = Infinity;
    for (let k = 0; k < 4; k++) {
      const pr = (_cX[k] - ax) * nx + (_cZ[k] - az) * nz;
      if (pr < bestProj) bestProj = pr;
    }
    let count = 0;
    for (let k = 0; k < 4; k++) {
      const pr = (_cX[k] - ax) * nx + (_cZ[k] - az) * nz;
      if (pr <= bestProj + 0.08) {
        cx += _cX[k];
        cz += _cZ[k];
        count++;
      }
    }
    cx /= count;
    cz /= count;
  } else {
    // B is reference, A is incident -> corners of A with maximum projection along +n
    _cX[0] = ax + aLx * hx + aFx * hz; _cZ[0] = az + aLz * hx + aFz * hz;
    _cX[1] = ax - aLx * hx + aFx * hz; _cZ[1] = az - aLz * hx + aFz * hz;
    _cX[2] = ax + aLx * hx - aFx * hz; _cZ[2] = az + aLz * hx - aFz * hz;
    _cX[3] = ax - aLx * hx - aFx * hz; _cZ[3] = az - aLz * hx - aFz * hz;
    let bestProj = -Infinity;
    for (let k = 0; k < 4; k++) {
      const pr = (_cX[k] - bx) * nx + (_cZ[k] - bz) * nz;
      if (pr > bestProj) bestProj = pr;
    }
    let count = 0;
    for (let k = 0; k < 4; k++) {
      const pr = (_cX[k] - bx) * nx + (_cZ[k] - bz) * nz;
      if (pr >= bestProj - 0.08) {
        cx += _cX[k];
        cz += _cZ[k];
        count++;
      }
    }
    cx /= count;
    cz /= count;
  }

  _sat.hit = true;
  _sat.pen = minPen;
  _sat.nx = nx;
  _sat.nz = nz;
  _sat.cx = cx;
  _sat.cz = cz;
  return true;
}

function clampCarInsideWall(car) {
  const prevS = car.s;
  project(car.pos.x, car.pos.z, _proj);
  const dWall = TRACK.outerEdge - car.params.halfWidth;
  if (_proj.d > dWall) {
    centerAt(_proj.s, _center);
    const pen = _proj.d - dWall;
    car.pos.x -= _center.nx * pen;
    car.pos.z -= _center.nz * pen;
    project(car.pos.x, car.pos.z, _proj);
  }
  car._unwrappedS += deltaS(prevS, _proj.s);
  car.s = _proj.s;
  car.d = _proj.d;
  const curLapIdx = Math.floor(car._unwrappedS / TRACK.length);
  if (curLapIdx > car.lap) car.lap = curLapIdx;
  car.lapProgress = car._unwrappedS / TRACK.length;
  car.pos.y = surfaceHeight(car.s, car.d);
}

/**
 * Resolve pairwise OBB collisions between all locally-simulated CarPhysics instances.
 * Call once per physics step after stepping all cars.
 */
export function resolveCarCollisions(cars) {
  if (!cars || cars.length < 2) return;
  const n = cars.length;
  for (let i = 0; i < n; i++) {
    const a = cars[i];
    if (!a) continue;
    const hx = a.params.halfWidth;
    const hz = a.params.halfLen;
    for (let j = i + 1; j < n; j++) {
      const b = cars[j];
      if (!b || (a.frozen && b.frozen)) continue;

      const dx = b.pos.x - a.pos.x;
      const dz = b.pos.z - a.pos.z;
      if (dx * dx + dz * dz > 36) continue; // broadphase (> 6 m apart)

      if (!testOBB(a.pos.x, a.pos.z, a.yaw, b.pos.x, b.pos.z, b.yaw, hx, hz)) continue;

      const pen = _sat.pen;
      const nx = _sat.nx;
      const nz = _sat.nz;
      const cx = _sat.cx;
      const cz = _sat.cz;

      // Lever arms computed at pre-separation contact geometry
      const rAx = cx - a.pos.x;
      const rAz = cz - a.pos.z;
      const rBx = cx - b.pos.x;
      const rBz = cz - b.pos.z;

      // Positional separation
      const corr = Math.max(0, pen - 0.005) * 0.85;
      if (corr > 0) {
        if (a.frozen) {
          b.pos.x += nx * corr;
          b.pos.z += nz * corr;
        } else if (b.frozen) {
          a.pos.x -= nx * corr;
          a.pos.z -= nz * corr;
        } else {
          const half = 0.5 * corr;
          a.pos.x -= nx * half;
          a.pos.z -= nz * half;
          b.pos.x += nx * half;
          b.pos.z += nz * half;
        }
      }

      // Contact-point velocities: omega x (rx,0,rz) = (+omega*rz, 0, -omega*rx)

      const vAx = a.vel.x + a.omega * rAz;
      const vAz = a.vel.z - a.omega * rAx;
      const vBx = b.vel.x + b.omega * rBz;
      const vBz = b.vel.z - b.omega * rBx;

      const rvx = vBx - vAx;
      const rvz = vBz - vAz;
      const vRelN = rvx * nx + rvz * nz;

      if (vRelN < 0) {
        const invMA = a.frozen ? 0 : 1 / a.params.mass;
        const invMB = b.frozen ? 0 : 1 / b.params.mass;
        const invIA = a.frozen ? 0 : 1 / a.params.Iz;
        const invIB = b.frozen ? 0 : 1 / b.params.Iz;

        // 2D cross product (r x n)_y = rz * nx - rx * nz
        const rAxN = rAz * nx - rAx * nz;
        const rBxN = rBz * nx - rBx * nz;
        const denomN = invMA + invMB + rAxN * rAxN * invIA + rBxN * rBxN * invIB;

        const e = a.params.carRestitution;
        const jn = (-(1 + e) * vRelN) / denomN;

        const impNx = jn * nx;
        const impNz = jn * nz;

        // Tangential Coulomb friction impulse
        const tx = -nz;
        const tz = nx;
        const vRelT = rvx * tx + rvz * tz;
        const rAxT = rAz * tx - rAx * tz;
        const rBxT = rBz * tx - rBx * tz;
        const denomT = invMA + invMB + rAxT * rAxT * invIA + rBxT * rBxT * invIB;
        let jt = -vRelT / denomT;
        const maxJt = a.params.carFriction * jn;
        if (jt > maxJt) jt = maxJt;
        else if (jt < -maxJt) jt = -maxJt;

        const impX = impNx + jt * tx;
        const impZ = impNz + jt * tz;

        if (!a.frozen) {
          a.vel.x -= impX * invMA;
          a.vel.z -= impZ * invMA;
          const dOmegaA = -(rAz * impX - rAx * impZ) * invIA;
          a.omega = Math.max(-5, Math.min(5, a.omega + dOmegaA));
        }
        if (!b.frozen) {
          b.vel.x += impX * invMB;
          b.vel.z += impZ * invMB;
          const dOmegaB = (rBz * impX - rBx * impZ) * invIB;
          b.omega = Math.max(-5, Math.min(5, b.omega + dOmegaB));
        }

        const impactSpd = -vRelN;
        if (impactSpd > a.carHit) a.carHit = impactSpd;
        if (impactSpd > b.carHit) b.carHit = impactSpd;

        if (impactSpd > 2.0) {
          const dmg = (impactSpd - 2.0) * 0.014;
          a.damage = Math.min(1, a.damage + dmg);
          b.damage = Math.min(1, b.damage + dmg);
        }
      }

      clampCarInsideWall(a);
      clampCarInsideWall(b);
    }
  }
}

/**
 * One-sided collision push: separates and applies impulse to a local CarPhysics
 * against a network-controlled proxy { id, pos:{x,y,z}, vel:{x,z}, yaw }.
 */
export function applyRemoteContact(car, proxy) {
  if (!car || car.frozen || !proxy || !proxy.pos || proxy.id === car.id) return;

  const dx = proxy.pos.x - car.pos.x;
  const dz = proxy.pos.z - car.pos.z;
  if (dx * dx + dz * dz > 36) return;

  const hx = car.params.halfWidth;
  const hz = car.params.halfLen;
  const pYaw = proxy.yaw !== undefined ? proxy.yaw : car.yaw;

  if (!testOBB(car.pos.x, car.pos.z, car.yaw, proxy.pos.x, proxy.pos.z, pYaw, hx, hz)) {
    return;
  }

  const pen = _sat.pen;
  const nx = _sat.nx;
  const nz = _sat.nz;
  const cx = _sat.cx;
  const cz = _sat.cz;

  const rAx = cx - car.pos.x;
  const rAz = cz - car.pos.z;

  // Push only local car out of the remote proxy
  const corr = Math.max(0, pen - 0.005) * 0.9;
  if (corr > 0) {
    car.pos.x -= nx * corr;
    car.pos.z -= nz * corr;
  }

  const vAx = car.vel.x + car.omega * rAz;
  const vAz = car.vel.z - car.omega * rAx;
  const vBx = proxy.vel ? proxy.vel.x || 0 : 0;
  const vBz = proxy.vel ? proxy.vel.z || 0 : 0;

  const rvx = vBx - vAx;
  const rvz = vBz - vAz;
  const vRelN = rvx * nx + rvz * nz;

  if (vRelN < 0) {
    const invM = 1 / car.params.mass;
    const invI = 1 / car.params.Iz;
    const rAxN = rAz * nx - rAx * nz;
    const denomN = invM + rAxN * rAxN * invI;
    const jn = (-(1 + car.params.carRestitution) * vRelN) / denomN;

    const tx = -nz;
    const tz = nx;
    const vRelT = rvx * tx + rvz * tz;
    const rAxT = rAz * tx - rAx * tz;
    const denomT = invM + rAxT * rAxT * invI;
    let jt = -vRelT / denomT;
    const maxJt = car.params.carFriction * jn;
    if (jt > maxJt) jt = maxJt;
    else if (jt < -maxJt) jt = -maxJt;

    const impX = jn * nx + jt * tx;
    const impZ = jn * nz + jt * tz;

    car.vel.x -= impX * invM;
    car.vel.z -= impZ * invM;
    const dOmega = -(rAz * impX - rAx * impZ) * invI;
    car.omega = Math.max(-5, Math.min(5, car.omega + dOmega));

    const impactSpd = -vRelN;
    if (impactSpd > car.carHit) car.carHit = impactSpd;
    if (impactSpd > 2.0) {
      car.damage = Math.min(1, car.damage + (impactSpd - 2.0) * 0.014);
    }
  }

  clampCarInsideWall(car);
}
