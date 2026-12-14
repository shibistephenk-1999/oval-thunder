/**
 * pickups.js — Sparse Tactical Track Pickups & Homing Rocket System for Oval Thunder.
 *
 * Places 6 clean, well-spaced glowing pads around the 3.17 km superspeedway (~1 every 530 m):
 *   - 3 Red-Orange Homing Rocket Pods (slows & damages rival ahead — never insta-kills)
 *   - 3 Emerald Chassis Repair Pads (restores chassis damage to 0% fresh)
 *
 * Zero per-frame allocations in the hot update loop; shared geometries & materials.
 */

import * as THREE from './vendor/three.module.js';
import { TRACK, worldFromTrack, surfaceNormal, deltaS } from './track.js';

// 6 tasteful, evenly-spaced tactical pads around the 3,171 m oval (3 rockets + 3 repairs)
const PAD_LAYOUT = [
  { s: 240,  d:  2.2, kind: 'rocket', respawnSec: 12 },
  { s: 780,  d: -3.2, kind: 'repair', respawnSec: 14 },
  { s: 1320, d:  1.6, kind: 'rocket', respawnSec: 12 },
  { s: 1860, d: -2.4, kind: 'repair', respawnSec: 14 },
  { s: 2400, d:  2.6, kind: 'rocket', respawnSec: 12 },
  { s: 2910, d: -2.2, kind: 'repair', respawnSec: 14 },
];

const PICKUP_RADIUS_SQ = 3.4 * 3.4;
const ROCKET_SPEED = 148;       // m/s (~330 mph — catches 205 mph stock cars cleanly!)
const ROCKET_HIT_RADIUS_SQ = 3.1 * 3.1;
const ROCKET_MAX_LIFE = 5.5;

const _up = new THREE.Vector3(0, 1, 0);
const _norm = new THREE.Vector3();
const _tmpDir = new THREE.Vector3();
const _tmpTarget = new THREE.Vector3();
const _pt = {};
const _sn = {};

function makePadMesh(kind, shared) {
  const root = new THREE.Group();

  // Glowing ground ring flush on banked asphalt
  const ringMat = kind === 'rocket' ? shared.rocketRingMat : shared.repairRingMat;
  const ring = new THREE.Mesh(shared.ringGeo, ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.06;
  root.add(ring);

  // Floating rotating 3D emblem
  const icon = new THREE.Group();
  icon.position.y = 1.15;

  if (kind === 'rocket') {
    const body = new THREE.Mesh(shared.podBodyGeo, shared.rocketMat);
    const nose = new THREE.Mesh(shared.podNoseGeo, shared.rocketNoseMat);
    nose.position.y = 0.56;
    const finA = new THREE.Mesh(shared.podFinGeo, shared.rocketFinMat);
    finA.position.y = -0.32;
    const finB = finA.clone();
    finB.rotation.y = Math.PI / 2;
    icon.add(body, nose, finA, finB);
    icon.rotation.z = -0.45;
  } else {
    // Glowing 3D Repair Cross emblem
    const barV = new THREE.Mesh(shared.crossVGeo, shared.repairMat);
    const barH = new THREE.Mesh(shared.crossHGeo, shared.repairMat);
    const halo = new THREE.Mesh(shared.repairHaloGeo, shared.repairRingMat);
    icon.add(barV, barH, halo);
  }

  root.add(icon);
  return { root, icon, ring };
}

function makeRocketProjectileMesh(shared) {
  const g = new THREE.Group();
  // Oriented along +Z forward so lookAt points nose cleanly at target!
  const body = new THREE.Mesh(shared.projBodyGeo, shared.projBodyMat);
  body.rotation.x = Math.PI / 2;
  const nose = new THREE.Mesh(shared.projNoseGeo, shared.rocketNoseMat);
  nose.rotation.x = Math.PI / 2;
  nose.position.z = 0.85;
  const flame = new THREE.Mesh(shared.projFlameGeo, shared.flameMat);
  flame.position.z = -0.85;
  g.add(body, nose, flame);
  return { g, flame };
}

export class PickupManager {
  constructor(scene) {
    this.scene = scene;
    this.root = new THREE.Group();
    this.root.name = 'OvalThunderPickups';
    scene.add(this.root);

    this._shared = {
      ringGeo: new THREE.RingGeometry(1.15, 1.65, 24),
      rocketRingMat: new THREE.MeshBasicMaterial({ color: 0xff5a1f, side: THREE.DoubleSide, transparent: true, opacity: 0.78 }),
      repairRingMat: new THREE.MeshBasicMaterial({ color: 0x22c55e, side: THREE.DoubleSide, transparent: true, opacity: 0.78 }),
      podBodyGeo: new THREE.CylinderGeometry(0.22, 0.22, 0.82, 12),
      podNoseGeo: new THREE.ConeGeometry(0.22, 0.42, 12),
      podFinGeo: new THREE.BoxGeometry(0.72, 0.28, 0.06),
      rocketMat: new THREE.MeshStandardMaterial({ color: 0xf8fafc, emissive: 0xff4500, emissiveIntensity: 0.35, roughness: 0.3, metalness: 0.5 }),
      rocketNoseMat: new THREE.MeshStandardMaterial({ color: 0xff3b1f, emissive: 0xff3b1f, emissiveIntensity: 0.55, roughness: 0.3 }),
      rocketFinMat: new THREE.MeshStandardMaterial({ color: 0xfacc15, emissive: 0xd97706, emissiveIntensity: 0.3, roughness: 0.4 }),
      crossVGeo: new THREE.BoxGeometry(0.32, 1.05, 0.24),
      crossHGeo: new THREE.BoxGeometry(1.05, 0.32, 0.24),
      repairHaloGeo: new THREE.TorusGeometry(0.78, 0.06, 8, 22),
      repairMat: new THREE.MeshStandardMaterial({ color: 0x4ade80, emissive: 0x16a34a, emissiveIntensity: 0.65, roughness: 0.25, metalness: 0.2 }),
      projBodyGeo: new THREE.CylinderGeometry(0.14, 0.16, 1.25, 10),
      projNoseGeo: new THREE.ConeGeometry(0.15, 0.48, 10),
      projFlameGeo: new THREE.SphereGeometry(0.28, 10, 8),
      projBodyMat: new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.7, roughness: 0.25 }),
      flameMat: new THREE.MeshBasicMaterial({ color: 0xffb703 }),
      blastGeo: new THREE.SphereGeometry(1.0, 14, 10),
    };

    this.pads = [];
    for (let i = 0; i < PAD_LAYOUT.length; i++) {
      const def = PAD_LAYOUT[i];
      worldFromTrack(def.s, def.d, _pt);
      surfaceNormal(def.s, def.d, _sn);
      const built = makePadMesh(def.kind, this._shared);
      built.root.position.set(_pt.x, _pt.y, _pt.z);
      _norm.set(_sn.x, _sn.y, _sn.z).normalize();
      built.root.quaternion.setFromUnitVectors(_up, _norm);
      this.root.add(built.root);
      this.pads.push({
        id: i,
        s: def.s,
        d: def.d,
        x: _pt.x,
        y: _pt.y,
        z: _pt.z,
        kind: def.kind,
        respawnSec: def.respawnSec,
        cooldown: 0,
        mesh: built.root,
        icon: built.icon,
        ring: built.ring,
      });
    }

    this.rockets = []; // active homing missiles
    this.blasts = [];  // expanding explosion spheres
  }

  reset() {
    for (let i = 0; i < this.pads.length; i++) {
      this.pads[i].cooldown = 0;
      this.pads[i].mesh.visible = true;
    }
    for (let i = 0; i < this.rockets.length; i++) {
      this.root.remove(this.rockets[i].mesh);
    }
    this.rockets.length = 0;
    for (let i = 0; i < this.blasts.length; i++) {
      this.root.remove(this.blasts[i].mesh);
      this.blasts[i].mesh.material.dispose();
    }
    this.blasts.length = 0;
  }

  /** Find nearest rival car ahead of `shooter` along the track loop (within 260 m). */
  findTargetAhead(shooter, cars) {
    let best = null;
    let bestDist = 260;
    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      if (c === shooter || c.finished) continue;
      const ds = deltaS(shooter.s, c.s);
      if (ds > 2.5 && ds < bestDist) {
        bestDist = ds;
        best = c;
      }
    }
    // If leader has nobody within 260 m ahead, lock onto nearest rival anywhere ahead up to half-lap
    if (!best) {
      let fallbackDist = TRACK.length * 0.45;
      for (let i = 0; i < cars.length; i++) {
        const c = cars[i];
        if (c === shooter || c.finished) continue;
        const ds = deltaS(shooter.s, c.s);
        if (ds > 2.5 && ds < fallbackDist) {
          fallbackDist = ds;
          best = c;
        }
      }
    }
    return best;
  }

  /** Spawn a homing rocket from `shooter` toward `target` (or straight ahead if target is null). */
  spawnRocket(shooter, target) {
    if (!shooter) return null;
    const built = makeRocketProjectileMesh(this._shared);
    const fwdX = Math.sin(shooter.yaw || 0);
    const fwdZ = Math.cos(shooter.yaw || 0);
    const startX = shooter.renderPos.x + fwdX * 3.0;
    const startY = shooter.renderPos.y + 0.95;
    const startZ = shooter.renderPos.z + fwdZ * 3.0;
    built.g.position.set(startX, startY, startZ);
    this.root.add(built.g);

    const rk = {
      shooter,
      target,
      mesh: built.g,
      flame: built.flame,
      pos: new THREE.Vector3(startX, startY, startZ),
      vel: new THREE.Vector3(fwdX * ROCKET_SPEED, 0, fwdZ * ROCKET_SPEED),
      life: ROCKET_MAX_LIFE,
    };
    this.rockets.push(rk);
    return rk;
  }

  _spawnBlast(x, y, z) {
    const mat = new THREE.MeshBasicMaterial({
      color: 0xff6b00,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    });
    const m = new THREE.Mesh(this._shared.blastGeo, mat);
    m.position.set(x, y + 0.6, z);
    this.root.add(m);
    this.blasts.push({ mesh: m, life: 0.45, maxLife: 0.45 });
  }

  update(dt, time, cars, callbacks) {
    // 1. Animate & check pickups
    for (let i = 0; i < this.pads.length; i++) {
      const pad = this.pads[i];
      if (pad.cooldown > 0) {
        pad.cooldown -= dt;
        if (pad.cooldown <= 0) {
          pad.cooldown = 0;
          pad.mesh.visible = true;
        }
        continue;
      }

      pad.icon.rotation.y = time * 2.2 + i;
      pad.icon.position.y = 1.12 + Math.sin(time * 3.8 + i) * 0.16;

      // Check car pickups
      for (let j = 0; j < cars.length; j++) {
        const c = cars[j];
        if (c.finished) continue;
        // Skip repair pad if car is already fresh (< 5% damage) so damaged cars can grab it
        if (pad.kind === 'repair' && (c.visual.damage || 0) < 0.05) continue;
        // Skip rocket pad if car already holds a rocket
        if (pad.kind === 'rocket' && c.hasRocket) continue;

        const dx = c.renderPos.x - pad.x;
        const dz = c.renderPos.z - pad.z;
        if (dx * dx + dz * dz <= PICKUP_RADIUS_SQ) {
          pad.cooldown = pad.respawnSec;
          pad.mesh.visible = false;
          if (callbacks && callbacks.onPickup) {
            callbacks.onPickup(c, pad.kind);
          }
          break;
        }
      }
    }

    // 2. Update flying Homing Rockets
    for (let i = this.rockets.length - 1; i >= 0; i--) {
      const rk = this.rockets[i];
      rk.life -= dt;
      if (rk.life <= 0) {
        this.root.remove(rk.mesh);
        this.rockets.splice(i, 1);
        continue;
      }

      if (rk.target && !rk.target.finished) {
        _tmpTarget.set(rk.target.renderPos.x, rk.target.renderPos.y + 0.85, rk.target.renderPos.z);
        _tmpDir.copy(_tmpTarget).sub(rk.pos);
        const dist = _tmpDir.length();
        if (dist > 0.01) {
          _tmpDir.multiplyScalar(ROCKET_SPEED / dist);
          const turn = 1 - Math.exp(-10 * dt);
          rk.vel.lerp(_tmpDir, turn);
          rk.vel.normalize().multiplyScalar(ROCKET_SPEED);
        }
      }

      rk.pos.addScaledVector(rk.vel, dt);
      rk.mesh.position.copy(rk.pos);
      _tmpTarget.copy(rk.pos).add(rk.vel);
      rk.mesh.lookAt(_tmpTarget);
      const flicker = 0.8 + Math.sin(time * 55 + i) * 0.3;
      rk.flame.scale.setScalar(flicker);

      // Impact check against target or any non-shooter rival in path
      let victim = null;
      for (let j = 0; j < cars.length; j++) {
        const c = cars[j];
        if (c === rk.shooter || c.finished) continue;
        const dx = c.renderPos.x - rk.pos.x;
        const dz = c.renderPos.z - rk.pos.z;
        if (dx * dx + dz * dz <= ROCKET_HIT_RADIUS_SQ) {
          victim = c;
          break;
        }
      }

      if (victim) {
        this._spawnBlast(rk.pos.x, rk.pos.y, rk.pos.z);
        this.root.remove(rk.mesh);
        this.rockets.splice(i, 1);
        if (callbacks && callbacks.onRocketImpact) {
          callbacks.onRocketImpact(rk.shooter, victim);
        }
      }
    }

    // 3. Expanding impact blast flash
    for (let i = this.blasts.length - 1; i >= 0; i--) {
      const b = this.blasts[i];
      b.life -= dt;
      if (b.life <= 0) {
        this.root.remove(b.mesh);
        b.mesh.material.dispose();
        this.blasts.splice(i, 1);
        continue;
      }
      const u = 1 - b.life / b.maxLife;
      b.mesh.scale.setScalar(0.8 + u * 4.2);
      b.mesh.material.opacity = (1 - u) * 0.85;
    }
  }
}
