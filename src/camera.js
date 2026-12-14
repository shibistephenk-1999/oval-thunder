/**
 * camera.js — Multi-mode motorsport camera controller for Oval Thunder.
 *
 * Modes: 'chase' (default), 'cockpit', 'hood', 'tv', plus 'menu' orbit.
 * Conventions (SPEC.md):
 *   Car local axes: +Z forward, +Y up, +X driver's left.
 *   Never clips into track surface (enforced via groundHeightAt).
 *   Zero per-frame allocations in update().
 */

import * as THREE from './vendor/three.module.js';
import { TRACK, worldFromTrack, groundHeightAt, deltaS, curvatureAt } from './track.js';

export const CAMERA_MODES = ['chase', 'cockpit', 'hood', 'tv'];

const MODE_LABELS = {
  chase: 'CHASE CAM',
  cockpit: 'COCKPIT CAM',
  hood: 'HOOD CAM',
  tv: 'TV BROADCAST',
  menu: 'STADIUM CAM',
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function dampFactor(lambda, dt) {
  return 1 - Math.exp(-lambda * dt);
}

function buildTvStations() {
  const L = TRACK.length;
  const [j1, j2, j3, j4] = TRACK.junctions;
  const midT12 = (j1 + j2) * 0.5;
  const midBack = (j2 + j3) * 0.5;
  const midT34 = (j3 + j4) * 0.5;

  // { s, d (offset from centerline, - infield / + outside), heightAboveGround }
  const defs = [
    { s: 35, d: 18, h: 11.5 },              // Start/Finish high grandstand gantry
    { s: j1 - 110, d: -26, h: 5.2 },        // Frontstretch to Turn 1 low infield
    { s: j1 + 140, d: 17, h: 13.0 },        // Turn 1 outside high sweep
    { s: midT12, d: -32, h: 7.5 },          // Turn 1-2 apex infield tower
    { s: j2 - 120, d: 17, h: 12.0 },        // Turn 2 exit high outside
    { s: j2 + 160, d: -24, h: 4.5 },        // Backstretch entry low infield
    { s: midBack, d: 20, h: 10.5 },         // Backstretch speed-trap outside
    { s: j3 - 110, d: -26, h: 5.5 },        // Turn 3 entry low infield
    { s: j3 + 150, d: 17, h: 13.5 },        // Turn 3 outside sweeping tower
    { s: midT34, d: -32, h: 8.0 },          // Turn 3-4 apex infield
    { s: j4 - 110, d: 18, h: 11.5 },        // Turn 4 exit run to frontstretch
    { s: L - 160, d: -22, h: 4.8 },         // Tri-oval sprint to checkered flag
  ];

  return defs.map((def) => {
    const p = worldFromTrack(def.s, def.d, {});
    const groundY = Math.max(p.y, groundHeightAt(p.x, p.z));
    return {
      s: ((def.s % L) + L) % L,
      pos: new THREE.Vector3(p.x, groundY + def.h, p.z),
    };
  });
}

export class CameraController {
  constructor(camera) {
    this.camera = camera;
    this.mode = 'chase';
    this.raceMode = 'chase';
    this._initialized = false;

    // Spring / damping state
    this._camPos = new THREE.Vector3(0, 12, 260);
    this._camVel = new THREE.Vector3();
    this._lookPos = new THREE.Vector3(0, 2, 250);
    this._camUp = new THREE.Vector3(0, 1, 0);
    this._fov = 62;

    // Chase yaw lag & cockpit look-into-turn smoothing
    this._lagYaw = Math.PI / 2;
    this._lookIntoTurn = 0;

    // Mode transition blending
    this._transT = 1;
    this._transDur = 0.35;
    this._fromPos = new THREE.Vector3();
    this._fromLook = new THREE.Vector3();
    this._fromUp = new THREE.Vector3(0, 1, 0);
    this._fromFov = 62;

    // Shake & impact impulse
    this._shakeTime = 0;
    this._impactShake = 0;

    // TV broadcast stations
    this._tvStations = buildTvStations();
    this._tvIndex = 0;
    this._tvHoldTimer = 0;

    // Menu orbit angle
    this._menuAngle = 0;

    // Reusable scratch objects (ZERO per-frame allocations)
    this._vCarPos = new THREE.Vector3();
    this._vCarFwd = new THREE.Vector3();
    this._vCarUp = new THREE.Vector3();
    this._vCarLeft = new THREE.Vector3();
    this._vTargetPos = new THREE.Vector3();
    this._vTargetLook = new THREE.Vector3();
    this._vTargetUp = new THREE.Vector3();
    this._vShake = new THREE.Vector3();
    this._vAnchor = new THREE.Vector3();
    this._vFallback = new THREE.Vector3();
    this._vWorldUp = new THREE.Vector3(0, 1, 0);
    this._qTurn = new THREE.Quaternion();
    this._qCar = new THREE.Quaternion();
  }

  getModeLabel() {
    return MODE_LABELS[this.mode] || 'CHASE CAM';
  }

  setMode(mode, instant = false) {
    const valid = mode === 'menu' || CAMERA_MODES.includes(mode);
    const next = valid ? mode : 'chase';
    if (next !== 'menu') {
      this.raceMode = next;
    }
    if (next === this.mode && !instant) return;

    this._fromPos.copy(this.camera.position);
    this._fromLook.copy(this._lookPos);
    this._fromUp.copy(this._camUp);
    this._fromFov = this.camera.fov;

    const isTvCut = next === 'tv' || this.mode === 'tv' || next === 'menu' || this.mode === 'menu';
    this.mode = next;

    if (instant || !this._initialized) {
      this._transT = 1;
      this._initialized = false;
    } else if (isTvCut) {
      // Crisp broadcast cut for TV cam
      this._transT = 1;
      this._tvHoldTimer = 0;
    } else {
      this._transT = 0;
      this._transDur = 0.34;
    }
  }

  cycleMode() {
    const idx = CAMERA_MODES.indexOf(this.raceMode);
    const next = CAMERA_MODES[(idx + 1) % CAMERA_MODES.length];
    this.setMode(next, false);
    return next;
  }

  snapToCar(car) {
    this._initialized = false;
    if (car) {
      this._lagYaw = car.yaw;
      this._camVel.set(0, 0, 0);
    }
  }

  triggerShake(strength) {
    const s = clamp(strength, 0, 1);
    if (s > this._impactShake) {
      this._impactShake = s;
    }
  }

  /**
   * Update camera each render frame.
   * @param {number} dt - Render frame delta time (seconds).
   * @param {object|null} car - Focus car entity { renderPos, renderQuat, yaw, s, speed, steer, draft, mesh }.
   */
  update(dt, car) {
    const safeDt = clamp(dt || 0.016, 0.001, 0.05);
    this._shakeTime += safeDt;
    this._impactShake = Math.max(0, this._impactShake - safeDt * 2.8);

    if (this.mode === 'menu' || !car) {
      this._updateMenuOrbit(safeDt, car);
      return;
    }

    // Extract car basis vectors into scratch vectors
    this._vCarPos.copy(car.renderPos);
    this._qCar.copy(car.renderQuat);
    this._vCarFwd.set(0, 0, 1).applyQuaternion(this._qCar).normalize();
    this._vCarUp.set(0, 1, 0).applyQuaternion(this._qCar).normalize();
    this._vCarLeft.set(1, 0, 0).applyQuaternion(this._qCar).normalize();

    const absSpeed = Math.abs(car.visual ? car.visual.speed : (car.speed || 0));
    const speedFrac = clamp(absSpeed / 92, 0, 1);
    const draft = car.draft || 0;

    let targetFov = 62;
    let minClearance = 0.8;

    if (this.mode === 'chase') {
      targetFov = 62 + 16 * speedFrac + 2.2 * draft;
      minClearance = 0.85;
      this._computeChase(safeDt, car, absSpeed, speedFrac);
    } else if (this.mode === 'cockpit') {
      targetFov = 68 + 8 * speedFrac;
      minClearance = 0.42;
      this._computeCockpit(safeDt, car, absSpeed, speedFrac);
    } else if (this.mode === 'hood') {
      targetFov = 66 + 12 * speedFrac;
      minClearance = 0.55;
      this._computeHood(safeDt, car, speedFrac);
    } else if (this.mode === 'tv') {
      minClearance = 1.0;
      targetFov = this._computeTv(safeDt, car);
    }

    // Apply subtle speed vibration + collision jolt
    if (this.mode !== 'tv') {
      const vibAmp = (this.mode === 'cockpit' ? 0.016 : 0.022) * speedFrac * speedFrac;
      const impAmp = this._impactShake * (this.mode === 'cockpit' ? 0.08 : 0.22);
      const totalAmp = vibAmp + impAmp;
      if (totalAmp > 0.0005) {
        const t = this._shakeTime;
        this._vShake.set(
          (Math.sin(t * 47.3) + 0.5 * Math.sin(t * 89.1)) * totalAmp,
          (Math.cos(t * 53.7) + 0.5 * Math.sin(t * 73.9)) * totalAmp * 0.85,
          Math.sin(t * 39.1) * totalAmp * 0.35
        );
        this._vTargetPos.add(this._vShake);
      }
    }

    // Ground clearance check — never clip into banked asphalt or apron
    const gh = groundHeightAt(this._vTargetPos.x, this._vTargetPos.z);
    if (this._vTargetPos.y < gh + minClearance) {
      this._vTargetPos.y = gh + minClearance;
    }

    // Smooth mode transition blend
    if (this._transT < 1) {
      this._transT = Math.min(1, this._transT + safeDt / this._transDur);
      const u = this._transT;
      const smooth = u * u * (3 - 2 * u);
      this.camera.position.lerpVectors(this._fromPos, this._vTargetPos, smooth);
      this._lookPos.lerpVectors(this._fromLook, this._vTargetLook, smooth);
      this._camUp.lerpVectors(this._fromUp, this._vTargetUp, smooth).normalize();
      this._fov = this._fromFov + (targetFov - this._fromFov) * smooth;
    } else {
      this.camera.position.copy(this._vTargetPos);
      this._lookPos.copy(this._vTargetLook);
      this._camUp.copy(this._vTargetUp);
      this._fov += (targetFov - this._fov) * dampFactor(8, safeDt);
    }

    // Final ground safety check after transition blend
    const finalGh = groundHeightAt(this.camera.position.x, this.camera.position.z);
    if (this.camera.position.y < finalGh + minClearance) {
      this.camera.position.y = finalGh + minClearance;
    }

    this.camera.up.copy(this._camUp);
    this.camera.lookAt(this._lookPos);

    if (Math.abs(this.camera.fov - this._fov) > 0.02) {
      this.camera.fov = this._fov;
      this.camera.updateProjectionMatrix();
    }

    this._initialized = true;
  }

  _computeChase(dt, car, absSpeed, speedFrac) {
    // Car heading yaw from forward vector
    const carYaw = Math.atan2(this._vCarFwd.x, this._vCarFwd.z);

    if (!this._initialized) {
      this._lagYaw = carYaw;
    } else {
      // Slight yaw lag so the player sees the car rotate into turns & slides
      const yawRate = 5.2 + 2.8 * speedFrac;
      const dYaw = wrapAngle(carYaw - this._lagYaw);
      this._lagYaw = wrapAngle(this._lagYaw + dYaw * dampFactor(yawRate, dt));
    }

    const backX = -Math.sin(this._lagYaw);
    const backZ = -Math.cos(this._lagYaw);

    // Pull slightly further back at 200 MPH for dramatic sense of speed
    const dist = 6.9 + 1.15 * speedFrac;
    const height = 2.35 + 0.25 * speedFrac;

    // Desired chase position using lagged heading + car elevation
    const desiredX = this._vCarPos.x + backX * dist;
    const desiredZ = this._vCarPos.z + backZ * dist;
    const desiredY = this._vCarPos.y + height;

    if (!this._initialized) {
      this._camPos.set(desiredX, desiredY, desiredZ);
      this._camVel.set(0, 0, 0);
      this._lookPos.copy(this._vCarPos).addScaledVector(this._vCarFwd, 8);
      this._lookPos.y += 1.15;
    } else {
      // Critically-damped spring on camera position
      const stiffness = 68;
      const damping = 16.5;
      const ax = (desiredX - this._camPos.x) * stiffness - this._camVel.x * damping;
      const ay = (desiredY - this._camPos.y) * stiffness - this._camVel.y * damping;
      const az = (desiredZ - this._camPos.z) * stiffness - this._camVel.z * damping;

      this._camVel.x += ax * dt;
      this._camVel.y += ay * dt;
      this._camVel.z += az * dt;

      this._camPos.x += this._camVel.x * dt;
      this._camPos.y += this._camVel.y * dt;
      this._camPos.z += this._camVel.z * dt;
    }

    this._vTargetPos.copy(this._camPos);

    // Look ahead of the car smoothly
    const lookAheadDist = 9.0 + 6.0 * speedFrac;
    const tx = this._vCarPos.x + this._vCarFwd.x * lookAheadDist;
    const ty = this._vCarPos.y + this._vCarFwd.y * lookAheadDist + 1.1;
    const tz = this._vCarPos.z + this._vCarFwd.z * lookAheadDist;

    if (!this._initialized) {
      this._vTargetLook.set(tx, ty, tz);
    } else {
      const lf = dampFactor(14, dt);
      this._vTargetLook.set(
        this._lookPos.x + (tx - this._lookPos.x) * lf,
        this._lookPos.y + (ty - this._lookPos.y) * lf,
        this._lookPos.z + (tz - this._lookPos.z) * lf
      );
    }

    // Subtle banking lean (30% car up + 70% world up)
    this._vTargetUp.copy(this._vWorldUp).lerp(this._vCarUp, 0.30).normalize();
  }

  _computeCockpit(dt, car, absSpeed, speedFrac) {
    const anchor = car.mesh && car.mesh.userData && car.mesh.userData.cockpitAnchor;
    if (anchor) {
      car.mesh.updateMatrixWorld(true);
      anchor.getWorldPosition(this._vAnchor);
      this._vTargetPos.copy(this._vAnchor);
    } else {
      // Fallback driver eye position (left-hand drive: +X is left)
      this._vFallback.set(0.34, 1.04, -0.16).applyQuaternion(this._qCar).add(this._vCarPos);
      this._vTargetPos.copy(this._vFallback);
    }

    // Look slightly into the turn (based on steering + track curvature)
    const steer = car.visual ? car.visual.steer : 0;
    const curv = curvatureAt(car.s || 0) * TRACK.radius; // 0 on straights, 1 in left turns
    const desiredTurnLook = clamp(steer * 0.14 + curv * 0.11 * speedFrac, -0.22, 0.24);
    this._lookIntoTurn += (desiredTurnLook - this._lookIntoTurn) * dampFactor(6.5, dt);

    this._qTurn.setFromAxisAngle(this._vCarUp, this._lookIntoTurn);
    this._vTargetLook.copy(this._vCarFwd).applyQuaternion(this._qTurn).multiplyScalar(32).add(this._vTargetPos);
    this._vTargetLook.y -= 0.45;

    // Follow car roll closely in cockpit
    this._vTargetUp.copy(this._vWorldUp).lerp(this._vCarUp, 0.88).normalize();
  }

  _computeHood(dt, car, speedFrac) {
    const anchor = car.mesh && car.mesh.userData && car.mesh.userData.hoodAnchor;
    if (anchor) {
      car.mesh.updateMatrixWorld(true);
      anchor.getWorldPosition(this._vAnchor);
      this._vTargetPos.copy(this._vAnchor);
    } else {
      this._vFallback.set(0, 1.08, 0.9).applyQuaternion(this._qCar).add(this._vCarPos);
      this._vTargetPos.copy(this._vFallback);
    }

    this._vTargetLook.copy(this._vCarFwd).multiplyScalar(28 + 10 * speedFrac).add(this._vTargetPos);
    this._vTargetLook.y -= 0.9;
    this._vTargetUp.copy(this._vWorldUp).lerp(this._vCarUp, 0.72).normalize();
  }

  _computeTv(dt, car) {
    this._tvHoldTimer += dt;
    const carS = car.s || 0;

    // Pick best trackside broadcast camera: prefer one slightly ahead of the car
    // Hysteresis prevents rapid switching between neighboring towers
    if (this._tvHoldTimer > 1.4 || !this._initialized) {
      let bestIdx = this._tvIndex;
      let bestScore = Infinity;

      for (let i = 0; i < this._tvStations.length; i++) {
        const st = this._tvStations[i];
        const ds = deltaS(carS, st.s); // positive if station is ahead of car
        // Sweet spot is station 30m..180m ahead, or up to 80m behind
        let score = Math.abs(ds - 65);
        if (ds < -95) score += 260;
        if (i === this._tvIndex) score -= 35; // hysteresis bonus for current cam
        if (score < bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }

      if (bestIdx !== this._tvIndex) {
        this._tvIndex = bestIdx;
        this._tvHoldTimer = 0;
      }
    }

    const station = this._tvStations[this._tvIndex];
    this._vTargetPos.copy(station.pos);

    // Smooth pan onto focus car
    const tx = this._vCarPos.x + this._vCarFwd.x * 2.5;
    const ty = this._vCarPos.y + 1.0;
    const tz = this._vCarPos.z + this._vCarFwd.z * 2.5;

    if (!this._initialized || this._tvHoldTimer < 0.05) {
      this._vTargetLook.set(tx, ty, tz);
    } else {
      const pf = dampFactor(11, dt);
      this._vTargetLook.set(
        this._lookPos.x + (tx - this._lookPos.x) * pf,
        this._lookPos.y + (ty - this._lookPos.y) * pf,
        this._lookPos.z + (tz - this._lookPos.z) * pf
      );
    }

    this._vTargetUp.copy(this._vWorldUp);

    // Dynamic telephoto zoom based on distance
    const dist = station.pos.distanceTo(this._vCarPos);
    return clamp(56 - (dist - 25) * 0.17, 17, 54);
  }

  _updateMenuOrbit(dt, car) {
    this._menuAngle += dt * 0.14;
    const center = car ? car.renderPos : this._vFallback.set(-22, 1.5, TRACK.radius);
    const radius = 26;
    const camX = center.x + Math.cos(this._menuAngle) * radius;
    const camZ = center.z + Math.sin(this._menuAngle) * radius;
    const gh = groundHeightAt(camX, camZ);
    const camY = Math.max(gh + 4.5, center.y + 7.5 + Math.sin(this._menuAngle * 0.7) * 2.0);

    this.camera.position.set(camX, camY, camZ);
    this._lookPos.set(center.x + 8, center.y + 1.4, center.z);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this._lookPos);

    if (Math.abs(this.camera.fov - 56) > 0.1) {
      this.camera.fov = 56;
      this.camera.updateProjectionMatrix();
    }
    this._initialized = true;
  }
}
