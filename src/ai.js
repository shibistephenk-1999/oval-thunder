/**
 * ai.js — Human-like oval stock-car AI driver for Oval Thunder.
 *
 * Produces realistic oval racing behavior:
 *   - High straightaway entry line diving to the low banked groove in turns
 *   - Physics-matched cornering speed targets (via maxCornerSpeed from physics.js)
 *   - Slipstream drafting, pull-out-to-pass with lane commitment hysteresis
 *   - Side-by-side pack awareness and collision avoidance
 *   - Skill/aggression personality variance and subtle human imperfection
 *   - Spin / wall-pin / infield recovery
 */

import {
  TRACK,
  centerAt,
  bankAt,
  curvatureAt,
  turnWeight,
  deltaS,
} from './track.js';
import { maxCornerSpeed, maxSteerAngle } from './physics.js';

const LOOKAHEAD_DISTANCES = [25, 60, 100, 150, 210];
const _c = { x: 0, z: 0, tx: 1, tz: 0, nx: 0, nz: 1, seg: 0 };
const _cNow = { x: 0, z: 0, tx: 1, tz: 0, nx: 0, nz: 1, seg: 0 };

function wrapAngle(a) {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function hashSeed(str) {
  let h = 2166136261;
  const s = String(str ?? 'ai');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

export class AIDriver {
  constructor(car, opts = {}) {
    this.car = car;
    this.skill = Math.max(0, Math.min(1, opts.skill !== undefined ? opts.skill : 0.7));
    this.aggression = Math.max(0, Math.min(1, opts.aggression !== undefined ? opts.aggression : 0.5));
    this.name = opts.name || `AI-${car ? car.id : 0}`;

    // Deterministic per-driver personality quirks
    const seed = hashSeed(`${this.name}_${car ? car.id : 0}`);
    const seed2 = hashSeed(`${this.name}_line_${car ? car.id : 0}`);
    this._phase1 = seed * Math.PI * 2;
    this._phase2 = seed2 * Math.PI * 2;
    this._straightPref = 2.6 + seed * 2.2;            // preferred straight lane (+2.6..+4.8)
    this._apexPref = -4.3 + (1 - this.skill) * 1.4 + (seed2 - 0.5) * 1.2; // turn apex (-4.9..-2.3)

    // Dynamic state (zero allocations in getInput)
    this._time = 0;
    this._targetD = car ? car.d : 0;
    this._passSide = 0;       // -1 = pass inside, +1 = pass outside, 0 = none
    this._passTimer = 0;
    this._stuckTimer = 0;
    this._reverseTimer = 0;
    this._reverseDir = 1;
    this._nitroHold = false;

    this._input = {
      throttle: 0,
      brake: 0,
      steer: 0,
      handbrake: false,
      nitro: false,
    };
  }

  _baseLineD(s) {
    const w = turnWeight(s + 55);
    return this._straightPref + (this._apexPref - this._straightPref) * w;
  }

  getInput(dt, allCars) {
    const inp = this._input;
    const car = this.car;
    if (!car) {
      inp.throttle = 0;
      inp.brake = 0;
      inp.steer = 0;
      inp.handbrake = false;
      inp.nitro = false;
      return inp;
    }

    if (dt > 0 && dt < 0.2) this._time += dt;
    else dt = 1 / 60;

    // On starting grid while frozen: build slight anticipation rev before green flag
    if (car.frozen) {
      inp.throttle = 0.25 + 0.15 * Math.sin(this._time * 3 + this._phase1);
      inp.brake = 0;
      inp.steer = 0;
      inp.handbrake = false;
      inp.nitro = false;
      return inp;
    }

    centerAt(car.s, _cNow);
    const trackYaw = Math.atan2(_cNow.tx, _cNow.tz);
    const headingErr = wrapAngle(trackYaw - car.yaw);

    // 1. Stuck / wall-pinned / spun recovery logic
    if (car.speed < 4.0) {
      this._stuckTimer += dt;
    } else {
      this._stuckTimer = Math.max(0, this._stuckTimer - dt * 2);
    }

    if (this._reverseTimer > 0) {
      this._reverseTimer -= dt;
      inp.throttle = 0;
      inp.brake = 1.0;
      // Steer opposite while backing off the wall so nose swings back down track
      inp.steer = this._reverseDir;
      inp.handbrake = false;
      inp.nitro = false;
      return inp;
    }

    // Check if pinned nose-first against the outer SAFER barrier
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    const facingWall = fx * _cNow.nx + fz * _cNow.nz > 0.25;
    if (this._stuckTimer > 1.0 && car.d > 6.2 && facingWall) {
      this._reverseTimer = 1.15;
      this._reverseDir = -1; // turn wheels right while reversing so nose swings left (inward)
      this._stuckTimer = 0;
      inp.throttle = 0;
      inp.brake = 1.0;
      inp.steer = this._reverseDir;
      inp.handbrake = false;
      inp.nitro = false;
      return inp;
    }

    // Spun / facing wrong way recovery
    if (Math.abs(headingErr) > 1.35) {
      const wantSteer = headingErr > 0 ? 1 : -1;
      if (car.d > 6.5 && facingWall && car.speed < 12) {
        this._reverseTimer = 1.0;
        this._reverseDir = -wantSteer;
      }
      inp.throttle = car.speed < 14 ? 0.55 : 0.15;
      inp.brake = car.speed > 20 ? 0.6 : 0;
      inp.steer = wantSteer;
      inp.handbrake = car.speed > 12 && Math.abs(headingErr) > 2.0;
      inp.nitro = false;
      return inp;
    }

    // 2. Compute physics-based target speed along look-ahead horizon
    const skillCorner = 0.83 + 0.165 * this.skill;
    const paceNoise = 1 + (1 - this.skill) * 0.014 * Math.sin(this._time * 0.35 + this._phase1);
    const dmgScale = 1 - 0.06 * car.damage;
    const aBrakeAI = 5.0 + 4.5 * this.skill;

    let vTarget = 105 * (0.90 + 0.10 * this.skill) * paceNoise * dmgScale;
    for (let i = 0; i < LOOKAHEAD_DISTANCES.length; i++) {
      const la = LOOKAHEAD_DISTANCES[i];
      const sLa = car.s + la;
      const kLa = curvatureAt(sLa);
      if (kLa > 0) {
        const bankLa = bankAt(sLa);
        const dLa = this._baseLineD(sLa);
        const vCorner = maxCornerSpeed(kLa, bankLa, dLa, car.params) * skillCorner * paceNoise * dmgScale;
        const vAllowed = Math.sqrt(vCorner * vCorner + 2 * aBrakeAI * Math.max(0, la - 15));
        if (vAllowed < vTarget) vTarget = vAllowed;
      }
    }

    // Slow slightly if way down on the infield grass to rejoin smoothly
    if (car.d < TRACK.innerEdge - TRACK.apronWidth) {
      vTarget = Math.min(vTarget, 48);
    }

    // 3. Base racing line + subtle human wander
    const wanderAmp = 0.12 + (1 - this.skill) * 0.65;
    const wander =
      wanderAmp *
      (0.65 * Math.sin(this._time * 0.62 + this._phase1) +
        0.35 * Math.sin(this._time * 1.31 + this._phase2));
    let desiredD = this._baseLineD(car.s) + wander;

    // 4. Traffic analysis: drafting, pull-out-to-pass, side-by-side avoidance
    if (this._passTimer > 0) this._passTimer = Math.max(0, this._passTimer - dt);

    let closestAheadDs = Infinity;
    let closestAhead = null;
    let insideBlocked = false;
    let outsideBlocked = false;
    let sidePush = 0;
    let emergencySlow = 0;

    const minClearance = 2.65 + (1 - this.aggression) * 0.65;

    if (allCars && allCars.length > 0) {
      for (let i = 0; i < allCars.length; i++) {
        const o = allCars[i];
        if (!o || o.id === car.id) continue;

        const ds = deltaS(car.s, o.s);
        const dd = o.d - car.d;

        // Side-by-side awareness (adjacent cars within +/- 8 m longitudinally)
        if (Math.abs(ds) < 8.0) {
          if (dd < 0 && dd > -5.0) insideBlocked = true;
          if (dd > 0 && dd < 5.0) outsideBlocked = true;

          const absDd = Math.abs(dd);
          if (absDd < minClearance + 0.8) {
            const strength = (minClearance + 0.8 - absDd) / (minClearance + 0.8);
            // Push away from the side-by-side car
            sidePush += (dd >= 0 ? -1 : 1) * strength * 2.4;
          }
        }

        // Check slightly ahead side-blocks for pass safety
        if (ds >= 0 && ds < 14) {
          if (dd < -1.5 && dd > -5.5) insideBlocked = true;
          if (dd > 1.5 && dd < 5.5) outsideBlocked = true;
        }

        // Closest car roughly in our lane ahead
        if (ds > 2.5 && ds < 36 && Math.abs(dd) < 2.6) {
          if (ds < closestAheadDs) {
            closestAheadDs = ds;
            closestAhead = o;
          }
        }
      }
    }

    if (closestAhead) {
      const ds = closestAheadDs;
      const oSpeed = closestAhead.speed || 0;
      const closing = car.speed - oSpeed;
      const passTrigger = 12 + (1 - this.aggression) * 7;

      const wantPass =
        ds < passTrigger ||
        oSpeed < vTarget - 1.8 ||
        (closing > 1.2 && ds < passTrigger + 8);

      if (!wantPass && ds > 10 && car.speed > 45) {
        // Tuck into slipstream draft behind the car ahead
        const draftBlend = Math.min(0.85, (36 - ds) / 20);
        desiredD = desiredD * (1 - draftBlend) + closestAhead.d * draftBlend;
      } else {
        // Pull out to pass! Commit to a clear side with hysteresis
        if (this._passTimer <= 0 || this._passSide === 0) {
          const roomIn = closestAhead.d - -7.6;
          const roomOut = 7.0 - closestAhead.d;
          const canIn = !insideBlocked && roomIn >= 3.1;
          const canOut = !outsideBlocked && roomOut >= 3.1;

          if (canIn && canOut) {
            // Prefer inside in turns (or when aggressive), whichever has more room on straights
            const inTurn = turnWeight(car.s + 30) > 0.35;
            if (inTurn) {
              this._passSide = this.aggression > 0.35 || roomIn >= roomOut ? -1 : 1;
            } else {
              this._passSide = roomIn >= roomOut ? -1 : 1;
            }
          } else if (canIn) {
            this._passSide = -1;
          } else if (canOut) {
            this._passSide = 1;
          } else {
            this._passSide = 0; // boxed in!
          }
          if (this._passSide !== 0) {
            this._passTimer = 1.6 + 0.6 * (1 - this.aggression);
          }
        }

        if (this._passSide !== 0) {
          const passLane = closestAhead.d + this._passSide * (minClearance + 0.75);
          desiredD = passLane;
        }

        // Avoid rear-ending if boxed in or closing fast right behind bumper
        if (ds < 11 && Math.abs(closestAhead.d - car.d) < 2.2) {
          const safeSpeed = Math.max(0, oSpeed - (11 - ds) * 0.7);
          if (safeSpeed < vTarget) {
            vTarget = safeSpeed;
            if (ds < 7.5 && closing > 1.5) {
              emergencySlow = Math.min(1, (closing + (7.5 - ds)) / 10);
            }
          }
        }
      }
    } else if (this._passTimer > 0 && this._passSide !== 0) {
      // Hold pass offset briefly while completing the overtake
      desiredD += this._passSide * 2.2 * Math.min(1, this._passTimer);
    } else {
      this._passSide = 0;
    }

    // Apply side-by-side avoidance bias and clamp safely inside track boundaries
    desiredD += sidePush;
    desiredD = Math.max(-7.8, Math.min(7.2, desiredD));

    // Smooth lateral target transitions so steering stays fluid
    const laneRate = 3.2 + 2.0 * this.skill;
    this._targetD += (desiredD - this._targetD) * Math.min(1, dt * laneRate);

    // 5. Pure-pursuit look-ahead steering + sideslip damping
    const laDist = Math.max(16, Math.min(50, 14 + Math.max(0, car.speed) * 0.42));
    centerAt(car.s + laDist, _c);
    const tx = _c.x + _c.nx * this._targetD;
    const tz = _c.z + _c.nz * this._targetD;

    const desiredYaw = Math.atan2(tx - car.pos.x, tz - car.pos.z);
    const err = wrapAngle(desiredYaw - car.yaw);

    // Subtle countersteer / lateral-velocity damping for smooth grounded Asphalt tracking
    const lx = Math.cos(car.yaw);
    const lz = -Math.sin(car.yaw);
    const vLat = car.vel.x * lx + car.vel.z * lz;
    const dampTerm = car.speed > 20 ? -0.15 * Math.atan2(vLat, car.speed) : 0;

    let steerCmd = (err + dampTerm) * 5.2;
    if (steerCmd > 1) steerCmd = 1;
    else if (steerCmd < -1) steerCmd = -1;

    // 6. Throttle, brake & tactical Nitro boost on straightaways
    const dv = vTarget - car.speed;
    const maxThrottle = 0.86 + 0.14 * this.skill;
    let throttle = 0;
    let brake = 0;

    if (dv > 0.8) {
      throttle = maxThrottle;
      brake = 0;
    } else if (dv > -1.5) {
      throttle = Math.max(0, maxThrottle * ((dv + 1.5) / 2.3));
      brake = 0;
    } else {
      throttle = 0;
      brake = Math.min(1, (-dv - 1.5) / 8.0);
    }

    if (emergencySlow > brake) {
      brake = emergencySlow;
      throttle = 0;
    }

    // Opportunistic AI Nitro burst on clear straights when charged
    const onStraight = curvatureAt(car.s) < 0.0012 && Math.abs(err) < 0.08 && brake === 0 && emergencySlow === 0;
    const carNitro = car.nitro || 0;
    if (onStraight && (this._nitroHold ? carNitro > 22 : carNitro > 68)) {
      this._nitroHold = true;
    } else if (!onStraight || carNitro <= 22) {
      this._nitroHold = false;
    }

    inp.throttle = throttle;
    inp.brake = brake;
    inp.steer = steerCmd;
    inp.handbrake = false;
    inp.nitro = this._nitroHold && this.skill > 0.35;
    return inp;
  }
}
