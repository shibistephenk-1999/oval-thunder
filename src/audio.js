/**
 * audio.js — Procedural WebAudio sound engine for Oval Thunder.
 *
 * Zero external audio files. Synthesizes:
 *   - Multi-oscillator pushrod V8 stock-car engines (waveshaper + throttle-driven lowpass + shift dip)
 *   - Dedicated local car voice + 4 nearest remote car voices with distance attenuation, stereo pan & Doppler
 *   - Slip-driven tyre squeal & speed-driven aerodynamic wind noise
 *   - Layered stadium crowd ambience with subtle random cheers/whistles + cheer() roar
 *   - Impact thump/crunch & race countdown beeps
 *
 * Safe no-op before init(), handles browser autoplay suspension automatically.
 */

const MAX_REMOTE_VOICES = 4;
const MAX_HEAR_DIST = 195;
const SPEED_OF_SOUND = 343;

let ctx = null;
let masterGain = null;
let compressor = null;
let whiteNoiseBuf = null;
let pinkNoiseBuf = null;
let driveCurve = null;

let muted = false;
let volume = 0.8;
let duckFactor = 1.0;
let initialized = false;
let unlockBound = false;

// Listener state
const listenerPos = { x: 0, y: 2, z: 0 };
const listenerPrevPos = { x: 0, y: 2, z: 0 };
const listenerVel = { x: 0, y: 0, z: 0 };
const listenerRight = { x: 1, y: 0, z: 0 };
let listenerInit = false;
let lastListenerTime = 0;

// Car tracking & voice pools
const carRecords = new Map(); // id -> record
let localVoice = null;
const remoteVoices = [];
const sortList = [];

// Local tyre squeal & wind nodes
let squealGain = null;
let squealFilter1 = null;
let squealFilter2 = null;
let windGain = null;
let windFilter = null;

// Crowd ambience nodes
let crowdLowGain = null;
let crowdHighGain = null;
let crowdHighFilter = null;
let crowdExcitement = 0;
let nextWhistleAt = 0;

// Rate limiters
let lastImpactTime = 0;
let lastRemoteAssignTime = 0;

function nowSec() {
  return typeof performance !== 'undefined' ? performance.now() * 0.001 : Date.now() * 0.001;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function createNoiseBuffers(audioCtx) {
  const sr = audioCtx.sampleRate;
  const len = sr * 2; // 2-second seamless loop

  const wBuf = audioCtx.createBuffer(1, len, sr);
  const wData = wBuf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    wData[i] = Math.random() * 2 - 1;
  }

  // Paul Kellet pink-noise approximation for warm crowd / wind rumble
  const pBuf = audioCtx.createBuffer(1, len, sr);
  const pData = pBuf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    pData[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
  }

  whiteNoiseBuf = wBuf;
  pinkNoiseBuf = pBuf;
}

function createDistortionCurve(amount = 3.2) {
  const n = 512;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * amount) / Math.tanh(amount);
  }
  return curve;
}

function createEngineVoice(audioCtx, dest, isHero) {
  const oscMain = audioCtx.createOscillator();
  const oscSub = audioCtx.createOscillator();
  const oscHarm = audioCtx.createOscillator();

  oscMain.type = 'sawtooth';
  oscSub.type = 'sawtooth';
  oscHarm.type = 'square';

  const gMain = audioCtx.createGain();
  const gSub = audioCtx.createGain();
  const gHarm = audioCtx.createGain();
  gMain.gain.value = isHero ? 0.46 : 0.42;
  gSub.gain.value = isHero ? 0.40 : 0.34;
  gHarm.gain.value = isHero ? 0.20 : 0.16;

  const mix = audioCtx.createGain();
  mix.gain.value = 0.85;

  const shaper = audioCtx.createWaveShaper();
  shaper.curve = driveCurve;
  shaper.oversample = 'none';

  const filter = audioCtx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 320;
  filter.Q.value = isHero ? 2.4 : 1.8;

  const outGain = audioCtx.createGain();
  outGain.gain.value = 0.0001;

  let panner = null;
  if (typeof audioCtx.createStereoPanner === 'function') {
    panner = audioCtx.createStereoPanner();
    panner.pan.value = 0;
  }

  oscMain.connect(gMain).connect(mix);
  oscSub.connect(gSub).connect(mix);
  oscHarm.connect(gHarm).connect(mix);
  mix.connect(shaper).connect(filter).connect(outGain);
  if (panner) {
    outGain.connect(panner).connect(dest);
  } else {
    outGain.connect(dest);
  }

  oscMain.start();
  oscSub.start();
  oscHarm.start();

  return {
    ownerId: null,
    oscMain,
    oscSub,
    oscHarm,
    filter,
    outGain,
    panner,
    isHero,
  };
}

function updateEngineVoice(voice, rpm, throttle, gainTarget, doppler, pan, shiftDip) {
  if (!ctx || !voice) return;
  const t = ctx.currentTime;
  const safeRpm = clamp(rpm || 1100, 750, 9600);
  const thr = clamp(throttle || 0, 0, 1);

  // 4-stroke V8 firing frequency = rpm / 15 Hz
  const fFire = (safeRpm / 15) * doppler;
  const tc = 0.025;

  voice.oscMain.frequency.setTargetAtTime(clamp(fFire, 25, 1600), t, tc);
  voice.oscSub.frequency.setTargetAtTime(clamp(fFire * 0.506, 18, 900), t, tc);
  voice.oscHarm.frequency.setTargetAtTime(clamp(fFire * 1.488, 35, 2400), t, tc);

  const dipMult = shiftDip ? 0.55 : 1.0;
  const cutoff = clamp(
    (185 + safeRpm * 0.14 + thr * (820 + safeRpm * 0.26)) * dipMult,
    140,
    4200
  );
  voice.filter.frequency.setTargetAtTime(cutoff, t, 0.03);

  const finalGain = clamp(gainTarget * (0.58 + 0.42 * thr) * (shiftDip ? 0.52 : 1.0), 0, 0.42);
  voice.outGain.gain.setTargetAtTime(finalGain, t, 0.035);

  if (voice.panner) {
    voice.panner.pan.setTargetAtTime(clamp(pan, -0.9, 0.9), t, 0.04);
  }
}

function setupLocalEffects(audioCtx, dest) {
  // Tyre squeal: dual resonant bandpass filters on white noise
  const sqSrc = audioCtx.createBufferSource();
  sqSrc.buffer = whiteNoiseBuf;
  sqSrc.loop = true;

  squealFilter1 = audioCtx.createBiquadFilter();
  squealFilter1.type = 'bandpass';
  squealFilter1.frequency.value = 1120;
  squealFilter1.Q.value = 9.5;

  squealFilter2 = audioCtx.createBiquadFilter();
  squealFilter2.type = 'bandpass';
  squealFilter2.frequency.value = 1860;
  squealFilter2.Q.value = 11.0;

  squealGain = audioCtx.createGain();
  squealGain.gain.value = 0;

  sqSrc.connect(squealFilter1).connect(squealGain);
  sqSrc.connect(squealFilter2).connect(squealGain);
  squealGain.connect(dest);
  sqSrc.start();

  // Aerodynamic wind rush: pink noise through sweeping bandpass/lowpass
  const wSrc = audioCtx.createBufferSource();
  wSrc.buffer = pinkNoiseBuf;
  wSrc.loop = true;

  windFilter = audioCtx.createBiquadFilter();
  windFilter.type = 'bandpass';
  windFilter.frequency.value = 420;
  windFilter.Q.value = 0.85;

  windGain = audioCtx.createGain();
  windGain.gain.value = 0;

  wSrc.connect(windFilter).connect(windGain).connect(dest);
  wSrc.start();
}

function setupCrowdAmbience(audioCtx, dest) {
  const lowSrc = audioCtx.createBufferSource();
  lowSrc.buffer = pinkNoiseBuf;
  lowSrc.loop = true;

  const lowFilt = audioCtx.createBiquadFilter();
  lowFilt.type = 'bandpass';
  lowFilt.frequency.value = 320;
  lowFilt.Q.value = 0.7;

  crowdLowGain = audioCtx.createGain();
  crowdLowGain.gain.value = 0;

  lowSrc.connect(lowFilt).connect(crowdLowGain).connect(dest);
  lowSrc.start();

  const highSrc = audioCtx.createBufferSource();
  highSrc.buffer = pinkNoiseBuf;
  highSrc.loop = true;

  crowdHighFilter = audioCtx.createBiquadFilter();
  crowdHighFilter.type = 'bandpass';
  crowdHighFilter.frequency.value = 1050;
  crowdHighFilter.Q.value = 1.1;

  crowdHighGain = audioCtx.createGain();
  crowdHighGain.gain.value = 0;

  highSrc.connect(crowdHighFilter).connect(crowdHighGain).connect(dest);
  highSrc.start(0, 0.37); // offset phase so low/high layers don't comb-filter
}

function triggerSubtleCrowdWhistle() {
  if (!ctx || !compressor || ctx.state !== 'running') return;
  const t = ctx.currentTime;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  const baseF = 1650 + Math.random() * 650;
  osc.type = 'sine';
  osc.frequency.setValueAtTime(baseF, t);
  osc.frequency.exponentialRampToValueAtTime(baseF * (1.12 + Math.random() * 0.14), t + 0.16);
  osc.frequency.exponentialRampToValueAtTime(baseF * 0.94, t + 0.34);

  const peak = 0.008 + 0.010 * crowdExcitement;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(peak, t + 0.05);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);

  osc.connect(g).connect(compressor);
  osc.start(t);
  osc.stop(t + 0.4);
}

function applyMasterGain() {
  if (!ctx || !masterGain) return;
  // Balanced headroom (0.54) + smooth broadcast ducking so live commentary is always crystal clear!
  const target = muted ? 0 : clamp(volume, 0, 1) * 0.54 * duckFactor;
  masterGain.gain.setTargetAtTime(target, ctx.currentTime, 0.06);
}

function tryResume() {
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
}

function assignAndUpdateRemoteVoices() {
  if (!ctx || remoteVoices.length === 0) return;
  const now = nowSec();
  sortList.length = 0;

  for (const rec of carRecords.values()) {
    if (rec.isLocal) continue;
    // Drop stale remote cars that stopped updating
    if (now - rec.lastSeen > 0.6) continue;
    const dx = rec.pos.x - listenerPos.x;
    const dy = rec.pos.y - listenerPos.y;
    const dz = rec.pos.z - listenerPos.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq > MAX_HEAR_DIST * MAX_HEAR_DIST) continue;
    rec.dist = Math.sqrt(distSq);
    sortList.push(rec);
  }

  sortList.sort((a, b) => a.dist - b.dist);
  const activeCount = Math.min(MAX_REMOTE_VOICES, sortList.length);

  // Release voices whose owners dropped out of top N
  for (let i = 0; i < remoteVoices.length; i++) {
    const v = remoteVoices[i];
    if (v.ownerId === null) continue;
    let stillTop = false;
    for (let k = 0; k < activeCount; k++) {
      if (sortList[k].id === v.ownerId) {
        stillTop = true;
        break;
      }
    }
    if (!stillTop) {
      v.ownerId = null;
      v.outGain.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.05);
    }
  }

  // Assign voices to top N nearest cars and update their synthesis params
  for (let k = 0; k < activeCount; k++) {
    const rec = sortList[k];
    let voice = null;
    for (let i = 0; i < remoteVoices.length; i++) {
      if (remoteVoices[i].ownerId === rec.id) {
        voice = remoteVoices[i];
        break;
      }
    }
    if (!voice) {
      for (let i = 0; i < remoteVoices.length; i++) {
        if (remoteVoices[i].ownerId === null) {
          voice = remoteVoices[i];
          voice.ownerId = rec.id;
          break;
        }
      }
    }
    if (!voice) continue;

    const dist = rec.dist;
    const invDist = dist > 0.001 ? 1 / dist : 0;
    const dx = (rec.pos.x - listenerPos.x) * invDist;
    const dy = (rec.pos.y - listenerPos.y) * invDist;
    const dz = (rec.pos.z - listenerPos.z) * invDist;

    // Relative velocity along line of sight (positive = moving toward listener)
    const relVx = rec.vel.x - listenerVel.x;
    const relVy = rec.vel.y - listenerVel.y;
    const relVz = rec.vel.z - listenerVel.z;
    const vToward = -(relVx * dx + relVy * dy + relVz * dz);
    const doppler = clamp(SPEED_OF_SOUND / (SPEED_OF_SOUND - vToward * 0.65), 0.78, 1.28);

    // Distance attenuation & stereo pan
    const att = 1 / (1 + Math.pow(dist / 18, 1.45));
    const gainTarget = 0.24 * att;
    const pan = dx * listenerRight.x + dy * listenerRight.y + dz * listenerRight.z;
    const shiftDip = now < rec.shiftDipUntil;

    updateEngineVoice(voice, rec.rpm, rec.throttle, gainTarget, doppler, pan, shiftDip);
  }
}

export const GameAudio = {
  init() {
    if (initialized) {
      tryResume();
      return;
    }
    const AudioCtx =
      typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AudioCtx) return;

    try {
      ctx = new AudioCtx();
    } catch {
      return;
    }
    initialized = true;

    compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.knee.value = 18;
    compressor.ratio.value = 5;
    compressor.attack.value = 0.006;
    compressor.release.value = 0.14;

    masterGain = ctx.createGain();
    masterGain.gain.value = muted ? 0 : clamp(volume, 0, 1) * 0.54 * duckFactor;

    compressor.connect(masterGain).connect(ctx.destination);

    createNoiseBuffers(ctx);
    driveCurve = createDistortionCurve(3.4);

    localVoice = createEngineVoice(ctx, compressor, true);
    remoteVoices.length = 0;
    for (let i = 0; i < MAX_REMOTE_VOICES; i++) {
      remoteVoices.push(createEngineVoice(ctx, compressor, false));
    }

    setupLocalEffects(ctx, compressor);
    setupCrowdAmbience(ctx, compressor);

    tryResume();

    if (!unlockBound && typeof window !== 'undefined') {
      unlockBound = true;
      const unlock = () => {
        tryResume();
        if (ctx && ctx.state === 'running') {
          window.removeEventListener('pointerdown', unlock);
          window.removeEventListener('keydown', unlock);
        }
      };
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock, { passive: true });
    }
  },

  setMuted(flag) {
    muted = !!flag;
    applyMasterGain();
  },

  setVolume(v) {
    volume = clamp(Number.isFinite(v) ? v : 0.8, 0, 1);
    applyMasterGain();
  },

  setDuck(ducked) {
    duckFactor = ducked ? 0.24 : 1.0;
    applyMasterGain();
  },

  updateListener(pos, quat) {
    const now = nowSec();
    if (pos) {
      if (listenerInit) {
        const dt = now - lastListenerTime;
        if (dt > 0.002 && dt < 0.25) {
          const vx = (pos.x - listenerPrevPos.x) / dt;
          const vy = (pos.y - listenerPrevPos.y) / dt;
          const vz = (pos.z - listenerPrevPos.z) / dt;
          // Ignore huge camera-switch teleports
          if (vx * vx + vy * vy + vz * vz < 140 * 140) {
            listenerVel.x += (vx - listenerVel.x) * 0.35;
            listenerVel.y += (vy - listenerVel.y) * 0.35;
            listenerVel.z += (vz - listenerVel.z) * 0.35;
          } else {
            listenerVel.x = 0;
            listenerVel.y = 0;
            listenerVel.z = 0;
          }
        }
      }
      listenerPrevPos.x = pos.x;
      listenerPrevPos.y = pos.y;
      listenerPrevPos.z = pos.z;
      listenerPos.x = pos.x;
      listenerPos.y = pos.y;
      listenerPos.z = pos.z;
      listenerInit = true;
      lastListenerTime = now;
    }

    if (quat) {
      // Camera right vector = quat * (1, 0, 0)
      const qx = quat.x || 0;
      const qy = quat.y || 0;
      const qz = quat.z || 0;
      const qw = quat.w !== undefined ? quat.w : 1;
      listenerRight.x = 1 - 2 * (qy * qy + qz * qz);
      listenerRight.y = 2 * (qx * qy + qw * qz);
      listenerRight.z = 2 * (qx * qz - qw * qy);
    }

    if (ctx) {
      assignAndUpdateRemoteVoices();
      lastRemoteAssignTime = now;
    }
  },

  updateCar(id, state) {
    if (!state) return;
    const now = nowSec();
    let rec = carRecords.get(id);
    const px = state.pos ? state.pos.x || 0 : 0;
    const py = state.pos ? state.pos.y || 0 : 0;
    const pz = state.pos ? state.pos.z || 0 : 0;

    if (!rec) {
      rec = {
        id,
        pos: { x: px, y: py, z: pz },
        vel: { x: 0, y: 0, z: 0 },
        rpm: state.rpm || 1100,
        lastRpm: state.rpm || 1100,
        throttle: state.throttle || 0,
        slip: state.slip || 0,
        speed: state.speed || 0,
        isLocal: !!state.isLocal,
        dist: 0,
        lastSeen: now,
        shiftDipUntil: 0,
      };
      carRecords.set(id, rec);
    } else {
      const dt = now - rec.lastSeen;
      if (dt > 0.002 && dt < 0.25) {
        const vx = (px - rec.pos.x) / dt;
        const vy = (py - rec.pos.y) / dt;
        const vz = (pz - rec.pos.z) / dt;
        if (vx * vx + vy * vy + vz * vz < 140 * 140) {
          rec.vel.x += (vx - rec.vel.x) * 0.4;
          rec.vel.y += (vy - rec.vel.y) * 0.4;
          rec.vel.z += (vz - rec.vel.z) * 0.4;
        }
      }
      rec.pos.x = px;
      rec.pos.y = py;
      rec.pos.z = pz;
      const newRpm = state.rpm !== undefined ? state.rpm : rec.rpm;
      // Detect crisp upshift RPM drop for brief gear-shift dip
      if (rec.lastRpm - newRpm > 420 && (state.throttle || 0) > 0.25) {
        rec.shiftDipUntil = now + 0.095;
      }
      rec.lastRpm = newRpm;
      rec.rpm = newRpm;
      rec.throttle = state.throttle || 0;
      rec.slip = state.slip || 0;
      rec.speed = state.speed || 0;
      rec.isLocal = !!state.isLocal;
      rec.lastSeen = now;
    }

    if (!ctx) return;

    if (rec.isLocal && localVoice) {
      localVoice.ownerId = id;
      const shiftDip = now < rec.shiftDipUntil;
      updateEngineVoice(localVoice, rec.rpm, rec.throttle, 0.30, 1.0, 0, shiftDip);

      const t = ctx.currentTime;
      const absSpd = Math.abs(rec.speed);

      // Tyre squeal driven by slip & speed
      if (squealGain && squealFilter1 && squealFilter2) {
        const slipAmt = clamp((rec.slip - 0.14) / 0.7, 0, 1) * clamp(absSpd / 15, 0, 1);
        squealGain.gain.setTargetAtTime(slipAmt * 0.16, t, 0.04);
        const fBase = 960 + Math.min(absSpd, 95) * 4.8 + slipAmt * 180;
        squealFilter1.frequency.setTargetAtTime(fBase, t, 0.05);
        squealFilter2.frequency.setTargetAtTime(fBase * 1.62, t, 0.05);
      }

      // Wind rush scales quadratically with speed above ~20 m/s
      if (windGain && windFilter) {
        const wNorm = clamp((absSpd - 18) / 76, 0, 1);
        windGain.gain.setTargetAtTime(wNorm * wNorm * 0.15, t, 0.06);
        windFilter.frequency.setTargetAtTime(260 + wNorm * 920, t, 0.06);
      }
    } else if (now - lastRemoteAssignTime > 0.04) {
      // Fallback update in case updateListener wasn't invoked this frame
      assignAndUpdateRemoteVoices();
      lastRemoteAssignTime = now;
    }
  },

  removeCar(id) {
    carRecords.delete(id);
    if (!ctx) return;
    const t = ctx.currentTime;
    if (localVoice && localVoice.ownerId === id) {
      localVoice.ownerId = null;
      localVoice.outGain.gain.setTargetAtTime(0.0001, t, 0.05);
      if (squealGain) squealGain.gain.setTargetAtTime(0, t, 0.05);
      if (windGain) windGain.gain.setTargetAtTime(0, t, 0.05);
    }
    for (let i = 0; i < remoteVoices.length; i++) {
      if (remoteVoices[i].ownerId === id) {
        remoteVoices[i].ownerId = null;
        remoteVoices[i].outGain.gain.setTargetAtTime(0.0001, t, 0.05);
      }
    }
  },

  crowd(excitement) {
    crowdExcitement = clamp(excitement || 0, 0, 1);
    if (!ctx || !crowdLowGain || !crowdHighGain || !crowdHighFilter) return;

    const t = ctx.currentTime;
    const e = crowdExcitement;
    crowdLowGain.gain.setTargetAtTime(0.035 + e * 0.095, t, 0.18);
    crowdHighGain.gain.setTargetAtTime(0.012 + e * e * 0.11, t, 0.18);
    crowdHighFilter.frequency.setTargetAtTime(880 + e * 720, t, 0.2);

    const now = nowSec();
    if (e > 0.45 && now >= nextWhistleAt) {
      triggerSubtleCrowdWhistle();
      nextWhistleAt = now + (1.6 + Math.random() * 2.8) * (1.25 - 0.5 * e);
    }
  },

  cheer() {
    if (!ctx || !compressor || !pinkNoiseBuf) return;
    tryResume();
    const t = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = pinkNoiseBuf;
    src.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.05;
    bp.frequency.setValueAtTime(560, t);
    bp.frequency.exponentialRampToValueAtTime(1420, t + 0.45);
    bp.frequency.exponentialRampToValueAtTime(820, t + 2.8);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(0.28, t + 0.35);
    env.gain.setValueAtTime(0.26, t + 1.1);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 3.0);

    src.connect(bp).connect(env).connect(compressor);
    src.start(t);
    src.stop(t + 3.1);

    // Subtle crowd whoops layered on top of the roar
    triggerSubtleCrowdWhistle();
  },

  impact(strength = 0.5) {
    if (!ctx || !compressor || !whiteNoiseBuf) return;
    const now = nowSec();
    if (now - lastImpactTime < 0.06) return;
    lastImpactTime = now;

    const s = clamp(strength, 0.05, 1);
    const t = ctx.currentTime;

    // Low body thump
    const thump = ctx.createOscillator();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(115 + s * 45, t);
    thump.frequency.exponentialRampToValueAtTime(34, t + 0.16);

    const thumpGain = ctx.createGain();
    thumpGain.gain.setValueAtTime(0.38 * s, t);
    thumpGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.20);

    thump.connect(thumpGain).connect(compressor);
    thump.start(t);
    thump.stop(t + 0.22);

    // Metallic / SAFER barrier crunch burst
    const crunch = ctx.createBufferSource();
    crunch.buffer = whiteNoiseBuf;

    const filt = ctx.createBiquadFilter();
    filt.type = 'bandpass';
    filt.frequency.setValueAtTime(650 + s * 950, t);
    filt.Q.value = 1.4;

    const crunchGain = ctx.createGain();
    crunchGain.gain.setValueAtTime(0.26 * s, t);
    crunchGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.14 + 0.14 * s);

    crunch.connect(filt).connect(crunchGain).connect(compressor);
    crunch.start(t);
    crunch.stop(t + 0.30);
  },

  countdownBeep(final = false) {
    if (!ctx || !compressor) return;
    tryResume();
    const t = ctx.currentTime;

    const dur = final ? 0.44 : 0.18;
    const freq = final ? 880 : 520;

    const osc = ctx.createOscillator();
    osc.type = final ? 'sawtooth' : 'triangle';
    osc.frequency.setValueAtTime(freq, t);

    const filt = ctx.createBiquadFilter();
    filt.type = 'lowpass';
    filt.frequency.value = final ? 2400 : 1400;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(final ? 0.24 : 0.19, t + 0.012);
    env.gain.setValueAtTime(final ? 0.22 : 0.17, t + dur * 0.65);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    osc.connect(filt).connect(env).connect(compressor);
    osc.start(t);
    osc.stop(t + dur + 0.02);

    if (final) {
      // Bright fifth harmonic for green-flag horn punch
      const osc2 = ctx.createOscillator();
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(freq * 1.5, t);
      const env2 = ctx.createGain();
      env2.gain.setValueAtTime(0.0001, t);
      env2.gain.linearRampToValueAtTime(0.14, t + 0.012);
      env2.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc2.connect(env2).connect(compressor);
      osc2.start(t);
      osc2.stop(t + dur + 0.02);
    }
  },

  rocketLaunch() {
    if (!ctx || !compressor || !whiteNoiseBuf) return;
    tryResume();
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(190, t);
    osc.frequency.exponentialRampToValueAtTime(620, t + 0.28);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.22, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.32);
    osc.connect(g).connect(compressor);
    osc.start(t);
    osc.stop(t + 0.34);

    const whoosh = ctx.createBufferSource();
    whoosh.buffer = whiteNoiseBuf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(900, t);
    bp.frequency.exponentialRampToValueAtTime(2400, t + 0.32);
    const wg = ctx.createGain();
    wg.gain.setValueAtTime(0.18, t);
    wg.gain.exponentialRampToValueAtTime(0.001, t + 0.34);
    whoosh.connect(bp).connect(wg).connect(compressor);
    whoosh.start(t);
    whoosh.stop(t + 0.36);
  },

  rocketHit() {
    if (!ctx || !compressor || !whiteNoiseBuf) return;
    tryResume();
    const t = ctx.currentTime;
    const boom = ctx.createOscillator();
    boom.type = 'sine';
    boom.frequency.setValueAtTime(135, t);
    boom.frequency.exponentialRampToValueAtTime(28, t + 0.42);
    const bg = ctx.createGain();
    bg.gain.setValueAtTime(0.45, t);
    bg.gain.exponentialRampToValueAtTime(0.001, t + 0.46);
    boom.connect(bg).connect(compressor);
    boom.start(t);
    boom.stop(t + 0.48);

    const blast = ctx.createBufferSource();
    blast.buffer = whiteNoiseBuf;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1400, t);
    lp.frequency.exponentialRampToValueAtTime(180, t + 0.42);
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.32, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
    blast.connect(lp).connect(ng).connect(compressor);
    blast.start(t);
    blast.stop(t + 0.48);
  },

  repair() {
    if (!ctx || !compressor) return;
    tryResume();
    const t = ctx.currentTime;
    [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t + idx * 0.055);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, t + idx * 0.055);
      g.gain.linearRampToValueAtTime(0.18, t + idx * 0.055 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, t + idx * 0.055 + 0.22);
      osc.connect(g).connect(compressor);
      osc.start(t + idx * 0.055);
      osc.stop(t + idx * 0.055 + 0.24);
    });
  },

  nitroIgnite() {
    if (!ctx || !compressor || !whiteNoiseBuf) return;
    tryResume();
    const t = ctx.currentTime;
    // Deep turbine thump + rising cyan plasma whoosh
    const sub = ctx.createOscillator();
    sub.type = 'triangle';
    sub.frequency.setValueAtTime(110, t);
    sub.frequency.exponentialRampToValueAtTime(340, t + 0.24);
    const sg = ctx.createGain();
    sg.gain.setValueAtTime(0.001, t);
    sg.gain.linearRampToValueAtTime(0.24, t + 0.025);
    sg.gain.exponentialRampToValueAtTime(0.001, t + 0.30);
    sub.connect(sg).connect(compressor);
    sub.start(t);
    sub.stop(t + 0.32);

    const jet = ctx.createBufferSource();
    jet.buffer = whiteNoiseBuf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.4;
    bp.frequency.setValueAtTime(650, t);
    bp.frequency.exponentialRampToValueAtTime(3200, t + 0.28);
    const jg = ctx.createGain();
    jg.gain.setValueAtTime(0.20, t);
    jg.gain.exponentialRampToValueAtTime(0.001, t + 0.34);
    jet.connect(bp).connect(jg).connect(compressor);
    jet.start(t);
    jet.stop(t + 0.36);
  },
};
