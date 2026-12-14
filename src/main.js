/**
 * main.js — Boot, WebGL renderer, adaptive FPS controller, 120 Hz physics loop,
 * race flow, multiplayer synchronization, and UI wiring for Oval Thunder.
 */

import * as THREE from './vendor/three.module.js';
import { TRACK, gridSlot, worldFromTrack, centerAt, wrapS } from './track.js';
import { World } from './world.js';
import { createCarMesh, updateCarMesh, CAR_LIVERIES } from './carModel.js';
import { CarPhysics, resolveCarCollisions, applyRemoteContact } from './physics.js';
import { AIDriver } from './ai.js';
import { CameraController } from './camera.js';
import { createInput } from './input.js';
import { HudManager, formatLapTime, formatGap } from './hud.js';
import { RaceCommentary } from './commentary.js';
import { PickupManager } from './pickups.js';

// ============================================================================
// Constants & Presets
// ============================================================================

const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.05;
const MAX_SUBSTEPS = 6;
const NET_SEND_INTERVAL = 1 / 30;
const PYLON_UPDATE_INTERVAL = 0.5;
const RESET_COOLDOWN_SEC = 3.0;
const WHEEL_RADIUS = 0.34;
const PREFS_KEY = 'ovalThunder.prefs.v1';

const QUALITY_PRESETS = {
  low: {
    name: 'low',
    shadows: false,
    shadowMapSize: 1024,
    crowdDensity: 0.35,
    pixelRatioCap: 1.0,
    antialias: false,
    drawDistance: 950,
  },
  medium: {
    name: 'medium',
    shadows: true,
    shadowMapSize: 1024,
    crowdDensity: 0.65,
    pixelRatioCap: 1.5,
    antialias: true,
    drawDistance: 1450,
  },
  high: {
    name: 'high',
    shadows: true,
    shadowMapSize: 2048,
    crowdDensity: 1.0,
    pixelRatioCap: 2.0,
    antialias: true,
    drawDistance: 2100,
  },
};

const FALLBACK_LIVERIES = [
  { color: '#e81d38', accent: '#ffb800', number: 24, sponsor: 'Voltline Energy' },
  { color: '#0066e6', accent: '#ffffff', number: 12, sponsor: 'Redline Tires' },
  { color: '#18a854', accent: '#ffe600', number: 7, sponsor: 'Apex Brake Co.' },
  { color: '#ff6a00', accent: '#11151f', number: 48, sponsor: 'Turbocore Oils' },
  { color: '#7b2cbf', accent: '#00e5ff', number: 88, sponsor: 'Hypergrid Cloud' },
  { color: '#f5b700', accent: '#121620', number: 3, sponsor: 'Ironclad Tools' },
  { color: '#00a8c6', accent: '#ff3b5c', number: 19, sponsor: 'Pulse Telemetry' },
  { color: '#d90429', accent: '#edf2f4', number: 91, sponsor: 'Stratos Aviation' },
  { color: '#2b2d42', accent: '#ff9f1c', number: 55, sponsor: 'Blacktop Racing' },
  { color: '#e01e84', accent: '#ffffff', number: 14, sponsor: 'NeonFuel Labs' },
  { color: '#1d3557', accent: '#a8dadc', number: 32, sponsor: 'Summit Logistics' },
  { color: '#38b000', accent: '#ffffff', number: 66, sponsor: 'Kinetic Batteries' },
];

const AI_NAMES = [
  'C. Vance',
  'M. Reyes',
  'D. Mercer',
  'J. Kowalski',
  'T. Holloway',
  'R. Delgado',
  'K. Lindholm',
  'S. Okafor',
  'B. Callahan',
  'A. Takahashi',
  'E. Morales',
  'L. Bennett',
];

const DIFFICULTY_CFG = {
  rookie: { skillMin: 0.45, skillMax: 0.65, aggMin: 0.25, aggMax: 0.45 },
  pro: { skillMin: 0.68, skillMax: 0.86, aggMin: 0.45, aggMax: 0.72 },
  champion: { skillMin: 0.85, skillMax: 0.99, aggMin: 0.62, aggMax: 0.92 },
};

const LIVERIES = Array.isArray(CAR_LIVERIES) && CAR_LIVERIES.length > 0 ? CAR_LIVERIES : FALLBACK_LIVERIES;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// ============================================================================
// Optional Modules (Audio & Net) — Resilient Dynamic Loaders
// ============================================================================

const NoopAudio = {
  init() {},
  setMuted() {},
  setVolume() {},
  updateListener() {},
  updateCar() {},
  removeCar() {},
  crowd() {},
  cheer() {},
  impact() {},
  countdownBeep() {},
};

let GameAudio = NoopAudio;
let audioInitialized = false;
let NetModule = null;
let net = null;

async function loadOptionalModules() {
  try {
    const audioMod = await import('./audio.js');
    if (audioMod && audioMod.GameAudio) {
      GameAudio = { ...NoopAudio, ...audioMod.GameAudio };
    }
  } catch (err) {
    console.warn('[Oval Thunder] Audio module unavailable; running silent:', err);
  }

  try {
    const mod = await import('./net.js');
    if (mod && mod.Net) {
      NetModule = mod;
      net = new mod.Net();
      bindNetEvents(net);
    }
  } catch (err) {
    console.warn('[Oval Thunder] Net module unavailable; offline Quick Race still active:', err);
  }
}

function ensureAudioGestureInit() {
  if (audioInitialized) return;
  audioInitialized = true;
  try {
    GameAudio.init();
    GameAudio.setVolume(prefs.volume / 100);
    GameAudio.setMuted(prefs.muted);
  } catch (_) {
    // ignore audio errors
  }
}

function getServerNow() {
  if (net) {
    if (typeof net.serverNow === 'function') return net.serverNow();
    if (typeof net.clockOffset === 'number') return Date.now() + net.clockOffset;
  }
  return Date.now();
}

// ============================================================================
// Snapshot Interpolator (Adapts net.js createInterpolator or Built-in Fallback)
// ============================================================================

class FallbackInterpolator {
  constructor(delayMs = 100) {
    this.delayMs = delayMs;
    this.buf = [];
    this.out = {
      p: [0, 0, 0],
      q: [0, 0, 0, 1],
      v: 0, st: 0, b: 0, th: 0, r: 1500, g: 1, s: 0, l: 0, dm: 0,
    };
    this._qA = new THREE.Quaternion();
    this._qB = new THREE.Quaternion();
    this._qR = new THREE.Quaternion();
  }

  push(pkt) {
    const t = typeof pkt.t === 'number' ? pkt.t : getServerNow();
    const copy = {
      p: pkt.p ? [pkt.p[0], pkt.p[1], pkt.p[2]] : [0, 0, 0],
      q: pkt.q ? [pkt.q[0], pkt.q[1], pkt.q[2], pkt.q[3]] : [0, 0, 0, 1],
      v: pkt.v || 0,
      st: pkt.st || 0,
      b: pkt.b || 0,
      th: pkt.th || 0,
      r: pkt.r || 1500,
      g: pkt.g || 1,
      s: pkt.s || 0,
      l: pkt.l || 0,
      dm: pkt.dm || 0,
      t,
    };
    this.buf.push(copy);
    if (this.buf.length > 24) this.buf.shift();
  }

  sample(nowMs) {
    const n = this.buf.length;
    if (n === 0) return null;
    const targetT = nowMs - this.delayMs;

    if (n === 1 || targetT <= this.buf[0].t) {
      return this._copyToOut(this.buf[0]);
    }

    const last = this.buf[n - 1];
    if (targetT >= last.t) {
      // Short dead-reckoning extrapolation up to 150ms for dropped packets
      const prev = this.buf[n - 2];
      const dtSeg = Math.max(1, last.t - prev.t);
      const extra = Math.min(150, targetT - last.t) / dtSeg;
      const o = this.out;
      o.p[0] = last.p[0] + (last.p[0] - prev.p[0]) * extra;
      o.p[1] = last.p[1] + (last.p[1] - prev.p[1]) * extra;
      o.p[2] = last.p[2] + (last.p[2] - prev.p[2]) * extra;
      o.q[0] = last.q[0]; o.q[1] = last.q[1]; o.q[2] = last.q[2]; o.q[3] = last.q[3];
      o.v = last.v; o.st = last.st; o.b = last.b; o.th = last.th;
      o.r = last.r; o.g = last.g; o.s = last.s; o.l = last.l; o.dm = last.dm;
      return o;
    }

    // Find bracketing snapshots
    let a = this.buf[0];
    let b = this.buf[1];
    for (let i = 0; i < n - 1; i++) {
      if (this.buf[i].t <= targetT && targetT <= this.buf[i + 1].t) {
        a = this.buf[i];
        b = this.buf[i + 1];
        break;
      }
    }

    const span = Math.max(1, b.t - a.t);
    const u = clamp((targetT - a.t) / span, 0, 1);
    const o = this.out;
    o.p[0] = a.p[0] + (b.p[0] - a.p[0]) * u;
    o.p[1] = a.p[1] + (b.p[1] - a.p[1]) * u;
    o.p[2] = a.p[2] + (b.p[2] - a.p[2]) * u;

    this._qA.set(a.q[0], a.q[1], a.q[2], a.q[3]);
    this._qB.set(b.q[0], b.q[1], b.q[2], b.q[3]);
    this._qR.slerpQuaternions(this._qA, this._qB, u);
    o.q[0] = this._qR.x; o.q[1] = this._qR.y; o.q[2] = this._qR.z; o.q[3] = this._qR.w;

    o.v = a.v + (b.v - a.v) * u;
    o.st = a.st + (b.st - a.st) * u;
    o.b = a.b + (b.b - a.b) * u;
    o.th = a.th + (b.th - a.th) * u;
    o.r = a.r + (b.r - a.r) * u;
    o.g = b.g;
    o.dm = a.dm + (b.dm - a.dm) * u;
    o.l = u < 0.5 ? a.l : b.l;

    // Wrap-aware s interpolation
    let ds = b.s - a.s;
    if (ds < -TRACK.length * 0.5) ds += TRACK.length;
    else if (ds > TRACK.length * 0.5) ds -= TRACK.length;
    o.s = wrapS(a.s + ds * u);
    return o;
  }

  _copyToOut(src) {
    const o = this.out;
    o.p[0] = src.p[0]; o.p[1] = src.p[1]; o.p[2] = src.p[2];
    o.q[0] = src.q[0]; o.q[1] = src.q[1]; o.q[2] = src.q[2]; o.q[3] = src.q[3];
    o.v = src.v; o.st = src.st; o.b = src.b; o.th = src.th;
    o.r = src.r; o.g = src.g; o.s = src.s; o.l = src.l; o.dm = src.dm;
    return o;
  }
}

function makeRemoteInterpolator(carId = 'remote') {
  const factory =
    (NetModule && typeof NetModule.createInterpolator === 'function' && NetModule.createInterpolator) ||
    (net && typeof net.createInterpolator === 'function' && net.createInterpolator.bind(net));

  if (factory) {
    try {
      const inst = factory({ delayMs: 115, maxExtrapolateMs: 220 });
      // Support 2-arg keyed interpolator from net.js using ONE consistent performance.now() clock!
      if (inst && typeof inst.push === 'function' && typeof inst.sample === 'function') {
        if (inst.push.length <= 1) return inst;
        const sampleBuf = {};
        const adapted = {
          p: [0, 0, 0],
          q: [0, 0, 0, 1],
          v: 0, st: 0, b: 0, th: 0, r: 1500, g: 1, s: 0, l: 0, dm: 0, ni: 0, dr: 0,
        };
        return {
          push(pkt) { inst.push(carId, pkt, performance.now()); },
          sample() {
            const r = inst.sample(carId, performance.now(), sampleBuf);
            if (!r) return null;
            adapted.p[0] = r.pos.x; adapted.p[1] = r.pos.y; adapted.p[2] = r.pos.z;
            adapted.q[0] = r.quat.x; adapted.q[1] = r.quat.y; adapted.q[2] = r.quat.z; adapted.q[3] = r.quat.w;
            adapted.v = r.speed; adapted.st = r.steer; adapted.b = r.brake; adapted.th = r.throttle;
            adapted.r = r.rpm; adapted.g = r.gear; adapted.s = r.s; adapted.l = r.lap; adapted.dm = r.damage;
            adapted.ni = r.ni || 0; adapted.dr = r.dr || 0;
            return adapted;
          },
          clear() { inst.remove(carId); },
        };
      }
    } catch (_) {
      // fall through to built-in interpolator
    }
  }
  return new FallbackInterpolator(100);
}

// ============================================================================
// Preferences & Persistent Driver Profile
// ============================================================================

const defaultPrefs = {
  name: 'Driver 1',
  number: LIVERIES[0].number || 88,
  color: LIVERIES[0].color || '#0c1b33',
  accent: LIVERIES[0].accent || '#ffbe0b',
  sponsor: LIVERIES[0].sponsor || 'APEX VOLT',
  liveryIndex: 0,
  quality: 'auto',
  atmosphere: 'daylight',
  units: 'MPH',
  camera: 'chase',
  volume: 75,
  muted: false,
  showFps: true,
  commentary: true,
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...defaultPrefs };
    const parsed = JSON.parse(raw);
    return { ...defaultPrefs, ...parsed };
  } catch (_) {
    return { ...defaultPrefs };
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {
    // ignore storage quota / privacy mode errors
  }
}

const prefs = loadPrefs();

// ============================================================================
// Global App State
// ============================================================================

let renderer = null;
let scene = null;
let camera = null;
let world = null;
let cameraCtrl = null;
let input = null;
let hud = null;
let commentary = null;
let pickups = null;

// Quality & Adaptive FPS state
let activeQualityName = 'medium';
let currentPixelRatio = 1.0;
const fpsCtrl = {
  sampleDeltas: [],
  refreshDetected: false,
  targetFps: 60,
  avgFrameMs: 16.6,
  fpsDisplay: 60,
  adjustTimer: 0,
  lowPressureSec: 0,
  highHeadroomSec: 0,
};

// Showcase preview car on menu/lobby
let showcaseCar = null;

// Multiplayer room state
const roomState = {
  inRoom: false,
  code: '',
  hostId: '',
  players: [],
  laps: 5,
  aiCount: 7,
  state: 'lobby',
  ready: false,
  serverResults: null,
};

// Active race state
const race = {
  phase: 'menu', // 'menu' | 'lobby' | 'countdown' | 'racing' | 'finished'
  isMultiplayer: false,
  isHost: true,
  paused: false,
  totalLaps: 5,
  difficulty: 'pro',
  cars: [],
  standings: [],
  localCar: null,
  startAtMs: 0,
  lastBeepStep: 0,
  greenBannerShown: false,
  whiteFlagShown: false,
  flag: 'none',
  raceElapsed: 0,
  finishDelayTimer: -1,
  lastLeaderId: null,
  cheerCooldown: 0,
  excitement: 0.25,
  excitementPulse: 0,
  resetCooldown: 0,
  netSendAccum: 0,
  pylonAccum: 0,
  accumulator: 0,
  elapsedTime: 0,
};

// Reusable scratch structures for ZERO per-frame allocations in hot loop
const MAX_CARS = 12;
const localSimPhysics = [];
const proxyPool = Array.from({ length: MAX_CARS }, () => ({
  id: '',
  pos: { x: 0, y: 0, z: 0 },
  vel: { x: 0, z: 0 },
  yaw: 0,
}));
const othersBuf = [];
const aiInfoPool = Array.from({ length: MAX_CARS }, () => ({ id: '', s: 0, d: 0, speed: 0 }));
const aiAllCarsBuf = [];
const pylonRowsBuf = [];
const audioNearestBuf = [];
const idleInput = { throttle: 0, brake: 0, steer: 0, handbrake: false, nitro: false };
const finishCoastInput = { throttle: 0.15, brake: 0.35, steer: 0, handbrake: false, nitro: false };
const worldInfoObj = {
  cameraPos: new THREE.Vector3(),
  focusPos: new THREE.Vector3(),
  excitement: 0.25,
  flag: 'none',
};
const scratchFwd = new THREE.Vector3();
const scratchCenter = {};
const scratchWorldPt = {};
const scratchNetPacket = {
  p: [0, 0, 0],
  q: [0, 0, 0, 1],
  v: 0, st: 0, b: 0, th: 0, r: 1500, g: 1, s: 0, l: 0, dm: 0, ni: 0, dr: 0, t: 0,
  ai: [],
};
const scratchAiPackets = Array.from({ length: MAX_CARS }, () => ({
  id: '',
  p: [0, 0, 0],
  q: [0, 0, 0, 1],
  v: 0, st: 0, b: 0, th: 0, r: 1500, g: 1, s: 0, l: 0, dm: 0, ni: 0, dr: 0, t: 0,
}));

// ============================================================================
// DOM Element References
// ============================================================================

const dom = {
  canvas: document.getElementById('game-canvas'),
  screenLoading: document.getElementById('screen-loading'),
  loadingBarFill: document.getElementById('loading-bar-fill'),
  loadingStatus: document.getElementById('loading-status'),

  screenMenu: document.getElementById('screen-menu'),
  menuTabs: Array.from(document.querySelectorAll('.menu-tab')),
  tabPanels: {
    quick: document.getElementById('tab-quick'),
    create: document.getElementById('tab-create'),
    join: document.getElementById('tab-join'),
    settings: document.getElementById('tab-settings'),
  },
  menuToast: document.getElementById('menu-toast'),

  quickLaps: document.getElementById('quick-laps'),
  quickAi: document.getElementById('quick-ai'),
  quickAiVal: document.getElementById('quick-ai-val'),
  quickDifficulty: document.getElementById('quick-difficulty'),
  btnStartQuick: document.getElementById('btn-start-quick'),

  createLaps: document.getElementById('create-laps'),
  createPassword: document.getElementById('create-password'),
  createAi: document.getElementById('create-ai'),
  createAiVal: document.getElementById('create-ai-val'),
  btnCreateRoom: document.getElementById('btn-create-room'),
  netStatusCreate: document.getElementById('net-status-create'),

  joinCode: document.getElementById('join-code'),
  joinPassword: document.getElementById('join-password'),
  btnJoinRoom: document.getElementById('btn-join-room'),
  netStatusJoin: document.getElementById('net-status-join'),

  setQuality: document.getElementById('set-quality'),
  setAtmosphere: document.getElementById('set-atmosphere'),
  setUnits: document.getElementById('set-units'),
  setCamera: document.getElementById('set-camera'),
  setVolume: document.getElementById('set-volume'),
  setVolumeVal: document.getElementById('set-volume-val'),
  setMuted: document.getElementById('set-muted'),
  setFps: document.getElementById('set-fps'),
  setCommentary: document.getElementById('set-commentary'),
  hudRocketBadge: document.getElementById('hud-rocket-badge'),
  btnTouchRocket: document.getElementById('btn-touch-rocket'),

  profileName: document.getElementById('profile-name'),
  profileNumber: document.getElementById('profile-number'),
  profileColor: document.getElementById('profile-color'),
  profileLiveryGrid: document.getElementById('profile-livery-grid'),
  profilePreviewBadge: document.getElementById('profile-preview-badge'),
  profilePreviewNum: document.getElementById('profile-preview-num'),
  profilePreviewSponsor: document.getElementById('profile-preview-sponsor'),

  screenLobby: document.getElementById('screen-lobby'),
  lobbyCode: document.getElementById('lobby-code'),
  btnCopyInvite: document.getElementById('btn-copy-invite'),
  lobbyPlayers: document.getElementById('lobby-players'),
  lobbyPlayerCount: document.getElementById('lobby-player-count'),
  lobbyHostControls: document.getElementById('lobby-host-controls'),
  lobbyLaps: document.getElementById('lobby-laps'),
  lobbyAi: document.getElementById('lobby-ai'),
  lobbyAiVal: document.getElementById('lobby-ai-val'),
  lobbySummary: document.getElementById('lobby-summary'),
  btnLobbyReady: document.getElementById('btn-lobby-ready'),
  btnLobbyStart: document.getElementById('btn-lobby-start'),
  btnLobbyLeave: document.getElementById('btn-lobby-leave'),
  lobbyToast: document.getElementById('lobby-toast'),

  screenPause: document.getElementById('screen-pause'),
  btnPauseResume: document.getElementById('btn-pause-resume'),
  btnPauseRestart: document.getElementById('btn-pause-restart'),
  btnPauseCam: document.getElementById('btn-pause-cam'),
  btnPauseLeave: document.getElementById('btn-pause-leave'),
  pauseQuality: document.getElementById('pause-quality'),
  pauseUnits: document.getElementById('pause-units'),
  pauseVolume: document.getElementById('pause-volume'),
  pauseVolumeVal: document.getElementById('pause-volume-val'),
  pauseFps: document.getElementById('pause-fps'),

  screenResults: document.getElementById('screen-results'),
  resultsHeroPos: document.getElementById('results-hero-pos'),
  resultsHeroSub: document.getElementById('results-hero-sub'),
  resultsStatTime: document.getElementById('results-stat-time'),
  resultsStatBest: document.getElementById('results-stat-best'),
  resultsStatTop: document.getElementById('results-stat-top'),
  resultsTbody: document.getElementById('results-tbody'),
  btnResultsAgain: document.getElementById('btn-results-again'),
  btnResultsMenu: document.getElementById('btn-results-menu'),
};

// ============================================================================
// UI Screen & Toast Helpers
// ============================================================================

function showScreen(name) {
  dom.screenLoading.classList.toggle('active', name === 'loading');
  dom.screenMenu.classList.toggle('active', name === 'menu');
  dom.screenLobby.classList.toggle('active', name === 'lobby');
  dom.screenPause.classList.toggle('active', name === 'pause');
  dom.screenResults.classList.toggle('active', name === 'results');

  const inHud = name === 'hud' || name === 'pause';
  if (hud) {
    hud.setVisible(inHud);
    hud.setTouchEnabled(inHud && input && input.isTouchDevice);
  }
}

function setLoading(pct, text) {
  if (dom.loadingBarFill) dom.loadingBarFill.style.width = `${pct}%`;
  if (dom.loadingStatus) dom.loadingStatus.textContent = text;
}

let menuToastTimer = 0;
function showMenuToast(msg, isInfo = false) {
  if (!dom.menuToast) return;
  dom.menuToast.textContent = msg;
  dom.menuToast.classList.toggle('info', isInfo);
  dom.menuToast.classList.remove('hidden');
  clearTimeout(menuToastTimer);
  menuToastTimer = setTimeout(() => dom.menuToast.classList.add('hidden'), 4500);
}

let lobbyToastTimer = 0;
function showLobbyToast(msg, isInfo = false) {
  if (!dom.lobbyToast) return;
  dom.lobbyToast.textContent = msg;
  dom.lobbyToast.classList.toggle('info', isInfo);
  dom.lobbyToast.classList.remove('hidden');
  clearTimeout(lobbyToastTimer);
  lobbyToastTimer = setTimeout(() => dom.lobbyToast.classList.add('hidden'), 4000);
}

function setNetStatusText(msg, kind = '') {
  for (const el of [dom.netStatusCreate, dom.netStatusJoin]) {
    if (!el) continue;
    el.textContent = msg;
    el.classList.remove('ok', 'err');
    if (kind) el.classList.add(kind);
  }
}

function switchMenuTab(tabName) {
  for (const btn of dom.menuTabs) {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  for (const [key, panel] of Object.entries(dom.tabPanels)) {
    if (panel) panel.classList.toggle('active', key === tabName);
  }
}

// ============================================================================
// Quality & Adaptive Pixel Ratio Controller
// ============================================================================

function pickInitialQualityName(setting) {
  if (setting !== 'auto' && QUALITY_PRESETS[setting]) return setting;
  const cores = navigator.hardwareConcurrency || 4;
  const isMobile = input && input.isTouchDevice;
  if (isMobile) return 'low';
  return cores >= 8 ? 'high' : 'medium';
}

function applyQualityPreset(name) {
  const preset = QUALITY_PRESETS[name] || QUALITY_PRESETS.medium;
  activeQualityName = preset.name;

  if (renderer) {
    renderer.shadowMap.enabled = Boolean(preset.shadows);
    const maxPr = Math.min(window.devicePixelRatio || 1, preset.pixelRatioCap);
    currentPixelRatio = Math.min(currentPixelRatio, maxPr);
    if (prefs.quality !== 'auto') {
      currentPixelRatio = maxPr;
    }
    renderer.setPixelRatio(currentPixelRatio);
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  }

  if (camera) {
    camera.far = preset.drawDistance;
    camera.updateProjectionMatrix();
  }

  if (world && typeof world.setQuality === 'function') {
    try {
      world.setQuality(preset);
    } catch (err) {
      console.warn('[Oval Thunder] world.setQuality error:', err);
    }
  }
}

function updateAdaptivePerformance(rawDt) {
  const frameMs = rawDt * 1000;
  fpsCtrl.avgFrameMs = fpsCtrl.avgFrameMs * 0.92 + frameMs * 0.08;
  fpsCtrl.fpsDisplay = fpsCtrl.avgFrameMs > 0.1 ? 1000 / fpsCtrl.avgFrameMs : 60;

  // Detect 120 Hz vs 60 Hz display during the first ~50 clean frames
  if (!fpsCtrl.refreshDetected && frameMs > 2 && frameMs < 40) {
    fpsCtrl.sampleDeltas.push(frameMs);
    if (fpsCtrl.sampleDeltas.length >= 48) {
      const sorted = fpsCtrl.sampleDeltas.slice().sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      fpsCtrl.targetFps = median < 11.2 ? 120 : 60;
      fpsCtrl.refreshDetected = true;
    }
  }

  if (prefs.quality !== 'auto' || !renderer) return;

  fpsCtrl.adjustTimer += rawDt;
  if (fpsCtrl.adjustTimer < 0.75) return;
  const stepSec = fpsCtrl.adjustTimer;
  fpsCtrl.adjustTimer = 0;

  const targetMs = 1000 / fpsCtrl.targetFps;
  const preset = QUALITY_PRESETS[activeQualityName];
  const maxPr = Math.min(window.devicePixelRatio || 1, preset.pixelRatioCap);
  const minPr = 0.65;

  if (fpsCtrl.avgFrameMs > targetMs * 1.18) {
    fpsCtrl.highHeadroomSec = 0;
    fpsCtrl.lowPressureSec += stepSec;
    if (currentPixelRatio > minPr + 0.02) {
      currentPixelRatio = Math.max(minPr, +(currentPixelRatio - 0.15).toFixed(2));
      renderer.setPixelRatio(currentPixelRatio);
    } else if (fpsCtrl.lowPressureSec > 2.2) {
      fpsCtrl.lowPressureSec = 0;
      if (activeQualityName === 'high') applyQualityPreset('medium');
      else if (activeQualityName === 'medium') applyQualityPreset('low');
    }
  } else if (fpsCtrl.avgFrameMs < targetMs * 0.75) {
    fpsCtrl.lowPressureSec = 0;
    fpsCtrl.highHeadroomSec += stepSec;
    if (fpsCtrl.highHeadroomSec > 2.5 && currentPixelRatio < maxPr - 0.02) {
      currentPixelRatio = Math.min(maxPr, +(currentPixelRatio + 0.1).toFixed(2));
      renderer.setPixelRatio(currentPixelRatio);
      fpsCtrl.highHeadroomSec = 0;
    }
  } else {
    fpsCtrl.lowPressureSec = Math.max(0, fpsCtrl.lowPressureSec - stepSec * 0.5);
    fpsCtrl.highHeadroomSec = Math.max(0, fpsCtrl.highHeadroomSec - stepSec * 0.5);
  }
}

// ============================================================================
// Showcase Car (Menu Background)
// ============================================================================

function clearShowcaseCar() {
  if (showcaseCar && showcaseCar.mesh) {
    scene.remove(showcaseCar.mesh);
  }
  showcaseCar = null;
}

function buildShowcaseCar() {
  clearShowcaseCar();
  if (!scene) return;
  const slot = gridSlot(0);
  const mesh = createCarMesh({
    color: prefs.color,
    accent: prefs.accent,
    number: prefs.number,
    sponsor: prefs.sponsor,
    driverName: prefs.name,
  });
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), slot.yaw);
  mesh.position.set(slot.x, slot.y, slot.z);
  mesh.quaternion.copy(q);
  scene.add(mesh);

  showcaseCar = {
    mesh,
    renderPos: new THREE.Vector3(slot.x, slot.y, slot.z),
    renderQuat: q,
    yaw: slot.yaw,
  };
}

// ============================================================================
// Car Factory & Race Lifecycle
// ============================================================================

function clearRaceEntities() {
  for (let i = 0; i < race.cars.length; i++) {
    const c = race.cars[i];
    if (c.mesh && scene) scene.remove(c.mesh);
    try {
      GameAudio.removeCar(c.id);
    } catch (_) {
      // ignore
    }
  }
  race.cars.length = 0;
  race.standings.length = 0;
  race.localCar = null;
  localSimPhysics.length = 0;
}

function createCarEntity({ id, name, number, color, accent, sponsor, gridIndex, isLocal, isAI, isRemote, difficulty }) {
  const slot = gridSlot(gridIndex);
  const mesh = createCarMesh({
    color,
    accent,
    number,
    sponsor,
    driverName: name,
  });

  const startQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), slot.yaw);
  mesh.position.set(slot.x, slot.y, slot.z);
  mesh.quaternion.copy(startQuat);
  scene.add(mesh);

  let physics = null;
  let ai = null;
  let interp = null;

  if (!isRemote) {
    physics = new CarPhysics({ id, s: slot.s, d: slot.d, yaw: slot.yaw });
    physics.freeze(true);
    if (isAI) {
      const cfg = DIFFICULTY_CFG[difficulty] || DIFFICULTY_CFG.pro;
      const t = (gridIndex % 11) / 10;
      const skill = clamp(cfg.skillMin + (cfg.skillMax - cfg.skillMin) * (1 - t * 0.55) + (Math.random() - 0.5) * 0.06, 0.35, 1.0);
      const aggression = clamp(cfg.aggMin + Math.random() * (cfg.aggMax - cfg.aggMin), 0.15, 0.98);
      ai = new AIDriver(physics, { skill, aggression, name });
    }
  } else {
    interp = makeRemoteInterpolator();
  }

  const startLap = physics ? (physics.lap || 0) : 0;
  const crossedStartOffset = slot.s > TRACK.length * 0.5 ? 1 : 0;

  const entity = {
    id,
    name,
    number,
    color,
    accent,
    sponsor,
    gridIndex,
    isLocal,
    isAI,
    isRemote,
    mesh,
    physics,
    ai,
    interp,
    prevPos: new THREE.Vector3(slot.x, slot.y, slot.z),
    currPos: new THREE.Vector3(slot.x, slot.y, slot.z),
    prevQuat: startQuat.clone(),
    currQuat: startQuat.clone(),
    renderPos: new THREE.Vector3(slot.x, slot.y, slot.z),
    renderQuat: startQuat.clone(),
    visual: {
      speed: 0,
      steer: 0,
      brake: 0,
      throttle: 0,
      wheelSpin: 0,
      damage: 0,
      sparks: 0,
      nitroActive: false,
      drifting: false,
    },
    vel: { x: 0, y: 0, z: 0 },
    yaw: slot.yaw,
    s: slot.s,
    d: slot.d,
    rpm: 1500,
    gear: 1,
    slip: 0,
    draft: 0,
    nitro: 50,
    isDrifting: false,
    isNitroActive: false,
    stuckInGrass: false,
    grassTimer: 0,
    _grassRoastSent: false,
    startLap,
    crossedStartOffset,
    rawLap: startLap,
    completedLaps: 0,
    raceProgress: (startLap - startLap - crossedStartOffset) + slot.s / TRACK.length,
    lapStartTime: 0,
    lastLapTime: null,
    bestLapTime: null,
    topSpeed: 0,
    finished: false,
    finishTime: null,
    hasRocket: false,
    aiFireTimer: 0,
    position: gridIndex + 1,
    gapAhead: 0,
    gapBehind: 0,
    gapToLeader: 0,
  };

  if (physics) {
    syncEntityFromPhysics(entity, true);
    localSimPhysics.push(physics);
  }

  return entity;
}

function syncEntityFromPhysics(car, snapPrev = false) {
  const ph = car.physics;
  if (!ph) return;
  car.currPos.set(ph.pos.x, ph.pos.y, ph.pos.z);
  car.currQuat.set(ph.quat.x, ph.quat.y, ph.quat.z, ph.quat.w);
  if (snapPrev) {
    car.prevPos.copy(car.currPos);
    car.prevQuat.copy(car.currQuat);
    car.renderPos.copy(car.currPos);
    car.renderQuat.copy(car.currQuat);
  }
  car.vel.x = ph.vel ? ph.vel.x : 0;
  car.vel.y = ph.vel ? ph.vel.y : 0;
  car.vel.z = ph.vel ? ph.vel.z : 0;
  car.yaw = ph.yaw;
  car.s = ph.s;
  car.d = ph.d;
  car.rawLap = ph.lap;
  car.rpm = ph.rpm;
  car.gear = ph.gear;
  car.slip = ph.slip || 0;
  car.draft = ph.draft || 0;
  car.nitro = ph.nitro !== undefined ? ph.nitro : 50;
  car.isDrifting = Boolean(ph.isDrifting);
  car.isNitroActive = Boolean(ph.isNitroActive);
  car.stuckInGrass = Boolean(ph.stuckInGrass);
  car.grassTimer = ph.grassTimer || 0;

  const v = car.visual;
  v.speed = ph.speed;
  v.steer = ph.steer;
  v.brake = ph.brake;
  v.throttle = ph.throttle;
  v.wheelSpin = ph.wheelSpin;
  v.damage = ph.damage;
  v.nitroActive = Boolean(ph.isNitroActive);
  v.drifting = Boolean(ph.isDrifting);
}

function startQuickRace() {
  ensureAudioGestureInit();
  clearShowcaseCar();
  clearRaceEntities();

  const laps = parseInt(dom.quickLaps.value, 10) || 5;
  const aiCount = clamp(parseInt(dom.quickAi.value, 10) || 0, 0, 11);
  const difficulty = dom.quickDifficulty.value || 'pro';

  race.isMultiplayer = false;
  race.isHost = true;
  race.paused = false;
  race.totalLaps = laps;
  race.difficulty = difficulty;
  roomState.serverResults = null;

  // Place player mid-pack or pole? Put player at grid slot (end of pack or P4/mid) — P6 or last makes pack racing exciting!
  // Let's place player in the middle/front-mid (slot min(aiCount, 3)) so you have cars ahead to draft AND behind!
  const playerSlot = Math.min(aiCount, 3);
  let aiIdx = 0;

  for (let i = 0; i < aiCount + 1; i++) {
    if (i === playerSlot) {
      const playerCar = createCarEntity({
        id: 'local',
        name: prefs.name.trim() || 'Driver 1',
        number: clamp(parseInt(prefs.number, 10) || 24, 1, 99),
        color: prefs.color,
        accent: prefs.accent,
        sponsor: prefs.sponsor,
        gridIndex: i,
        isLocal: true,
        isAI: false,
        isRemote: false,
        difficulty,
      });
      race.cars.push(playerCar);
      race.localCar = playerCar;
    } else {
      const liv = LIVERIES[(aiIdx + 1) % LIVERIES.length];
      const num = liv.number === prefs.number ? ((liv.number + 13) % 98) + 1 : liv.number;
      const aiCar = createCarEntity({
        id: `ai-${aiIdx}`,
        name: AI_NAMES[aiIdx % AI_NAMES.length],
        number: num,
        color: liv.color,
        accent: liv.accent,
        sponsor: liv.sponsor,
        gridIndex: i,
        isLocal: false,
        isAI: true,
        isRemote: false,
        difficulty,
      });
      race.cars.push(aiCar);
      aiIdx++;
    }
  }

  beginCountdown(performance.now() + 5000, false);
}

function startMultiplayerRace(serverStartAtMs) {
  ensureAudioGestureInit();
  clearShowcaseCar();
  clearRaceEntities();

  const players = roomState.players || [];
  const humanCount = players.length;
  const aiCount = clamp(roomState.aiCount || 0, 0, Math.max(0, MAX_CARS - humanCount));
  const myId = net ? net.id : '';
  const isHost = Boolean(net && net.isHost);

  race.isMultiplayer = true;
  race.isHost = isHost;
  race.paused = false;
  race.totalLaps = roomState.laps || 5;
  race.difficulty = 'pro';
  roomState.serverResults = null;

  // Deterministic grid across all peers: humans 0..H-1, AI H..H+A-1
  for (let i = 0; i < humanCount; i++) {
    const p = players[i];
    const isLocal = p.id === myId;
    const liv = LIVERIES[i % LIVERIES.length];
    const car = createCarEntity({
      id: p.id,
      name: p.name || `Driver ${i + 1}`,
      number: p.number || liv.number,
      color: p.color || liv.color,
      accent: isLocal ? prefs.accent : liv.accent,
      sponsor: isLocal ? prefs.sponsor : liv.sponsor,
      gridIndex: i,
      isLocal,
      isAI: false,
      isRemote: !isLocal,
      difficulty: 'pro',
    });
    race.cars.push(car);
    if (isLocal) race.localCar = car;
  }

  for (let a = 0; a < aiCount; a++) {
    const gridIndex = humanCount + a;
    const liv = LIVERIES[(a + 3) % LIVERIES.length];
    const car = createCarEntity({
      id: `ai-${a}`,
      name: AI_NAMES[a % AI_NAMES.length],
      number: liv.number,
      color: liv.color,
      accent: liv.accent,
      sponsor: liv.sponsor,
      gridIndex,
      isLocal: false,
      isAI: true,
      isRemote: !isHost, // Host simulates AI; non-hosts interpolate AI from host packets
      difficulty: 'pro',
    });
    race.cars.push(car);
  }

  beginCountdown(serverStartAtMs, true);
}

function beginCountdown(startAtMs, isServerClock) {
  race.phase = 'countdown';
  race.startAtMs = startAtMs;
  race.usesServerClock = isServerClock;
  race.lastBeepStep = 0;
  race.greenBannerShown = false;
  race.whiteFlagShown = false;
  race.flag = 'none';
  race.raceElapsed = 0;
  race.finishDelayTimer = -1;
  race.lastLeaderId = null;
  race.cheerCooldown = 0;
  race.excitement = 0.35;
  race.excitementPulse = 0;
  race.resetCooldown = 0;
  race.accumulator = 0;

  race.standings = race.cars.slice();
  updateStandingsAndGaps();
  if (pickups) pickups.reset();
  if (dom.hudRocketBadge) dom.hudRocketBadge.classList.add('hidden');
  if (dom.btnTouchRocket) dom.btnTouchRocket.classList.add('hidden');

  cameraCtrl.setMode(prefs.camera || 'chase', true);
  cameraCtrl.snapToCar(race.localCar);
  input.setGameplayEnabled(true);

  hud.setSettings({
    units: prefs.units,
    showFps: prefs.showFps,
    muted: prefs.muted,
    cameraLabel: cameraCtrl.getModeLabel(),
    showRtt: race.isMultiplayer,
  });
  hud.setStartLights('red', 0);
  showScreen('hud');
}

function triggerGreenFlag() {
  race.phase = 'racing';
  race.flag = 'green';
  race.raceElapsed = 0;
  race.excitementPulse = 0.45;

  for (let i = 0; i < race.cars.length; i++) {
    const c = race.cars[i];
    c.lapStartTime = 0;
    if (c.physics) c.physics.freeze(false);
  }

  hud.setStartLights('green', 5);
  hud.showFlag('green', 'GREEN FLAG', 'RACE UNDERWAY — STAY LOW IN THE DRAFT', 3.0);
  if (commentary) commentary.onGreenFlag(race.standings, race.localCar, race.cars);
  try {
    GameAudio.countdownBeep(true);
    GameAudio.cheer();
  } catch (_) {
    // ignore
  }

  setTimeout(() => {
    if (race.phase === 'racing') {
      hud.setStartLights('hidden', 0);
    }
  }, 1400);
}

function resetCarToTrack(car, isAutoGrass = false) {
  if (!car || !car.physics) return;
  const fromGrass = Boolean(car.stuckInGrass || car.physics.stuckInGrass);
  const s = wrapS(fromGrass ? (car.physics.lastTrackS ?? car.s ?? 0) : (car.s || 0));
  worldFromTrack(s, 0, scratchWorldPt);
  centerAt(s, scratchCenter);
  const yaw = Math.atan2(scratchCenter.tx, scratchCenter.tz);

  car.physics.setTransform({
    x: scratchWorldPt.x,
    z: scratchWorldPt.z,
    yaw,
    speed: fromGrass ? 8 : 12,
  });
  car._grassRoastSent = false;
  syncEntityFromPhysics(car, true);
  if (car.isLocal) {
    cameraCtrl.snapToCar(car);
    hud.showAlert(
      isAutoGrass ? 'AUTO-RESET TO TRACK — STAY OFF THE GRASS!' : 'CAR RESET TO TRACK',
      true,
      1.8
    );
  }
}

function triggerTrackReset() {
  if (race.phase !== 'racing' || !race.localCar || !race.localCar.physics || race.localCar.finished) return;
  const car = race.localCar;
  const stuck = Boolean(car.stuckInGrass || car.physics.stuckInGrass);
  if (!stuck && race.resetCooldown > 0) {
    hud.showAlert(`RESET READY IN ${race.resetCooldown.toFixed(1)}S`, true, 1.0);
    return;
  }

  resetCarToTrack(car, false);
  if (!stuck) {
    race.resetCooldown = RESET_COOLDOWN_SEC;
  }
}

function togglePause(forceState) {
  if (race.phase !== 'racing' && race.phase !== 'countdown') return;
  const next = typeof forceState === 'boolean' ? forceState : !race.paused;
  race.paused = next;

  if (next) {
    input.setGameplayEnabled(false);
    if (commentary) commentary.stop();
    dom.btnPauseRestart.classList.toggle('hidden', race.isMultiplayer);
    syncPauseSettingsUI();
    showScreen('pause');
  } else {
    input.setGameplayEnabled(true);
    showScreen('hud');
  }
}

function exitToMenu(leaveNetRoom = true) {
  race.paused = false;
  race.phase = 'menu';
  race.isMultiplayer = false;
  input.setGameplayEnabled(false);
  if (commentary) commentary.stop();

  if (leaveNetRoom && roomState.inRoom && net) {
    try { net.leaveRoom(); } catch (_) { /* ignore */ }
    roomState.inRoom = false;
  }

  clearRaceEntities();
  buildShowcaseCar();
  cameraCtrl.setMode('menu', true);
  showScreen('menu');
}

function returnToLobbyFromResults() {
  if (!roomState.inRoom) {
    exitToMenu(false);
    return;
  }
  if (net && net.isHost && typeof net.returnToLobby === 'function') {
    try { net.returnToLobby(); } catch (_) { /* ignore */ }
  }
  race.paused = false;
  race.phase = 'lobby';
  input.setGameplayEnabled(false);
  clearRaceEntities();
  buildShowcaseCar();
  cameraCtrl.setMode('menu', true);
  renderLobbyUI();
  showScreen('lobby');
}

// ============================================================================
// Lap Progress, Standings, Results
// ============================================================================

function updateCarLapTiming(car) {
  // Compute completed laps cleanly regardless of whether physics.lap initialized at 0 or -1
  const rawDelta = car.rawLap - car.startLap - car.crossedStartOffset;
  const completed = Math.max(0, rawDelta);
  car.raceProgress = rawDelta + (car.s / TRACK.length);

  if (car.visual.speed > car.topSpeed) {
    car.topSpeed = car.visual.speed;
  }

  if (race.phase !== 'racing' || car.finished) return;

  if (completed > car.completedLaps) {
    const lapTime = Math.max(1, race.raceElapsed - car.lapStartTime);
    car.completedLaps = completed;
    car.lastLapTime = lapTime;
    if (car.bestLapTime === null || lapTime < car.bestLapTime) {
      car.bestLapTime = lapTime;
    }
    car.lapStartTime = race.raceElapsed;

    if (car.isLocal && race.isMultiplayer && net) {
      try { net.sendLap({ lap: car.completedLaps, time: lapTime }); } catch (_) { /* ignore */ }
    }

    if (car.completedLaps >= race.totalLaps) {
      car.finished = true;
      car.finishTime = race.raceElapsed;

      if (car.isLocal) {
        race.flag = 'checkered';
        race.excitementPulse = 0.6;
        hud.showFlag('checkered', 'CHECKERED FLAG', `FINISHED P${car.position}`, 4.0);
        try { GameAudio.cheer(); } catch (_) { /* ignore */ }
        if (commentary) commentary.onFinish(race.standings, car);

        if (race.isMultiplayer && net) {
          try { net.sendFinish({ time: race.raceElapsed }); } catch (_) { /* ignore */ }
        }
        race.finishDelayTimer = 2.4;
      }
    }
  }
}

function compareStandings(a, b) {
  if (a.finished && b.finished) {
    return (a.finishTime || 0) - (b.finishTime || 0);
  }
  if (a.finished !== b.finished) {
    return a.finished ? -1 : 1;
  }
  return b.raceProgress - a.raceProgress;
}

function updateStandingsAndGaps() {
  race.standings.sort(compareStandings);
  const leader = race.standings[0];
  if (!leader) return;

  for (let i = 0; i < race.standings.length; i++) {
    const c = race.standings[i];
    c.position = i + 1;
    const refSpeed = Math.max(30, Math.abs(c.visual.speed), 65);

    if (i === 0) {
      c.gapToLeader = 0;
      c.gapAhead = 0;
    } else {
      const ahead = race.standings[i - 1];
      if (c.finished && leader.finished) {
        c.gapToLeader = Math.max(0, c.finishTime - leader.finishTime);
      } else {
        c.gapToLeader = Math.max(0, (leader.raceProgress - c.raceProgress) * TRACK.length / refSpeed);
      }

      if (c.finished && ahead.finished) {
        c.gapAhead = Math.max(0, c.finishTime - ahead.finishTime);
      } else {
        c.gapAhead = Math.max(0, (ahead.raceProgress - c.raceProgress) * TRACK.length / refSpeed);
      }
    }

    if (i < race.standings.length - 1) {
      const behind = race.standings[i + 1];
      const bSpeed = Math.max(30, Math.abs(behind.visual.speed), 65);
      if (c.finished && behind.finished) {
        c.gapBehind = Math.max(0, behind.finishTime - c.finishTime);
      } else {
        c.gapBehind = Math.max(0, (c.raceProgress - behind.raceProgress) * TRACK.length / bSpeed);
      }
    } else {
      c.gapBehind = 0;
    }
  }

  // Leader change cheer & White Flag check
  if (race.phase === 'racing') {
    if (race.lastLeaderId && race.lastLeaderId !== leader.id && race.raceElapsed > 4 && race.cheerCooldown <= 0) {
      race.excitementPulse = Math.max(race.excitementPulse, 0.45);
      race.cheerCooldown = 6.0;
      try { GameAudio.cheer(); } catch (_) { /* ignore */ }
    }
    race.lastLeaderId = leader.id;

    if (!race.whiteFlagShown && leader.completedLaps === race.totalLaps - 1 && race.totalLaps > 1) {
      race.whiteFlagShown = true;
      if (race.flag !== 'checkered') {
        race.flag = 'white';
      }
      race.excitementPulse = Math.max(race.excitementPulse, 0.55);
      hud.showFlag('white', 'WHITE FLAG', 'FINAL LAP — ONE TO GO!', 3.8);
      try { GameAudio.cheer(); } catch (_) { /* ignore */ }
      if (commentary) commentary.onWhiteFlag(race.standings);
    }
  }
}

function showResultsScreen() {
  race.phase = 'finished';
  input.setGameplayEnabled(false);

  const local = race.localCar;
  const pos = local ? local.position : 1;
  const ordinal = pos === 1 ? 'VICTORY!' : pos <= 3 ? 'PODIUM FINISH' : 'RACE COMPLETE';
  dom.resultsHeroPos.textContent = `P${pos} — ${ordinal}`;
  dom.resultsHeroSub.textContent = `${race.totalLaps}-Lap Superspeedway Feature • ${race.cars.length} Cars`;

  dom.resultsStatTime.textContent = formatLapTime(local ? (local.finishTime || race.raceElapsed) : race.raceElapsed);
  dom.resultsStatBest.textContent = formatLapTime(local ? local.bestLapTime : null);
  const topVal = local ? Math.round(local.topSpeed * (prefs.units === 'KMH' ? 3.6 : 2.23693629)) : 0;
  dom.resultsStatTop.textContent = `${topVal} ${prefs.units}`;

  dom.btnResultsAgain.textContent = race.isMultiplayer ? 'RETURN TO LOBBY' : 'RACE AGAIN';

  renderResultsTable();
  showScreen('results');
}

function renderResultsTable() {
  const frag = document.createDocumentFragment();
  const localId = race.localCar ? race.localCar.id : '';

  // Prefer official server finish rows if received in multiplayer
  const serverRows = race.isMultiplayer && Array.isArray(roomState.serverResults) && roomState.serverResults.length > 0
    ? roomState.serverResults
    : null;

  if (serverRows) {
    const winnerTime = serverRows[0] ? serverRows[0].time : null;
    for (let i = 0; i < serverRows.length; i++) {
      const r = serverRows[i];
      const car = race.cars.find((c) => c.id === r.id);
      const tr = document.createElement('tr');
      if (r.id === localId) tr.className = 'is-you';

      const tdPos = document.createElement('td');
      tdPos.textContent = `P${r.pos || i + 1}`;
      const tdNum = document.createElement('td');
      const sw = document.createElement('span');
      sw.className = 'table-swatch';
      sw.style.background = car ? car.color : '#e81d38';
      tdNum.append(sw, document.createTextNode(car ? `#${car.number}` : '#--'));
      const tdName = document.createElement('td');
      tdName.textContent = r.name || (car ? car.name : 'Driver');
      const tdLaps = document.createElement('td');
      tdLaps.textContent = `${race.totalLaps}/${race.totalLaps}`;
      const tdBest = document.createElement('td');
      tdBest.textContent = formatLapTime(car ? car.bestLapTime : null);
      const tdGap = document.createElement('td');
      tdGap.textContent = i === 0
        ? formatLapTime(r.time)
        : (r.time != null && winnerTime != null ? formatGap(r.time - winnerTime, '+') : 'RUNNING');

      tr.append(tdPos, tdNum, tdName, tdLaps, tdBest, tdGap);
      frag.appendChild(tr);
    }
  } else {
    const leader = race.standings[0];
    for (let i = 0; i < race.standings.length; i++) {
      const c = race.standings[i];
      const tr = document.createElement('tr');
      if (c.id === localId) tr.className = 'is-you';

      const tdPos = document.createElement('td');
      tdPos.textContent = `P${i + 1}`;
      const tdNum = document.createElement('td');
      const sw = document.createElement('span');
      sw.className = 'table-swatch';
      sw.style.background = c.color || '#e81d38';
      tdNum.append(sw, document.createTextNode(`#${c.number}`));
      const tdName = document.createElement('td');
      tdName.textContent = c.name;
      const tdLaps = document.createElement('td');
      tdLaps.textContent = `${Math.min(race.totalLaps, c.completedLaps)}/${race.totalLaps}`;
      const tdBest = document.createElement('td');
      tdBest.textContent = formatLapTime(c.bestLapTime);
      const tdGap = document.createElement('td');
      if (i === 0) {
        tdGap.textContent = c.finished ? formatLapTime(c.finishTime) : formatLapTime(race.raceElapsed);
      } else if (c.finished && leader && leader.finished) {
        tdGap.textContent = formatGap(c.finishTime - leader.finishTime, '+');
      } else {
        tdGap.textContent = formatGap(c.gapToLeader, '+');
      }

      tr.append(tdPos, tdNum, tdName, tdLaps, tdBest, tdGap);
      frag.appendChild(tr);
    }
  }

  dom.resultsTbody.textContent = '';
  dom.resultsTbody.appendChild(frag);
}

// ============================================================================
// Physics Step (120 Hz Fixed) & Multiplayer Packet Sync
// ============================================================================

function stepPhysics(dt, playerInput) {
  const cars = race.cars;
  const count = cars.length;

  // 1. Snapshot prevPos/prevQuat and refresh reusable proxy + AI arrays
  aiAllCarsBuf.length = 0;
  for (let i = 0; i < count; i++) {
    const c = cars[i];
    if (c.physics) {
      c.prevPos.copy(c.currPos);
      c.prevQuat.copy(c.currQuat);
    }
    const px = proxyPool[i];
    px.id = c.id;
    px.pos.x = c.physics ? c.physics.pos.x : c.renderPos.x;
    px.pos.y = c.physics ? c.physics.pos.y : c.renderPos.y;
    px.pos.z = c.physics ? c.physics.pos.z : c.renderPos.z;
    px.vel.x = c.physics ? c.physics.vel.x : c.vel.x;
    px.vel.z = c.physics ? c.physics.vel.z : c.vel.z;
    px.yaw = c.physics ? c.physics.yaw : c.yaw;

    const aiInfo = aiInfoPool[i];
    aiInfo.id = c.id;
    aiInfo.s = c.physics ? c.physics.s : c.s;
    aiInfo.d = c.physics ? c.physics.d : c.d;
    aiInfo.speed = c.physics ? c.physics.speed : c.visual.speed;
    aiAllCarsBuf.push(aiInfo);
  }

  // 2. Step each locally simulated car
  for (let i = 0; i < count; i++) {
    const c = cars[i];
    if (!c.physics) continue;

    othersBuf.length = 0;
    for (let j = 0; j < count; j++) {
      if (j !== i) othersBuf.push(proxyPool[j]);
    }

    let ctrl = idleInput;
    if (race.phase === 'racing') {
      if (c.isLocal) {
        ctrl = c.finished ? finishCoastInput : (race.paused ? finishCoastInput : playerInput);
      } else if (c.ai) {
        ctrl = c.finished ? finishCoastInput : c.ai.getInput(dt, aiAllCarsBuf);
      }
    }

    c.physics.step(dt, ctrl, othersBuf);
  }

  // 3. Resolve local car-to-car collisions once per physics step
  if (localSimPhysics.length > 1) {
    resolveCarCollisions(localSimPhysics);
  }

  // 4. Multiplayer one-sided contact between local car and remote cars
  if (race.isMultiplayer && race.localCar && race.localCar.physics) {
    const localPh = race.localCar.physics;
    for (let i = 0; i < count; i++) {
      const c = cars[i];
      if (!c.isRemote) continue;
      const dx = localPh.pos.x - proxyPool[i].pos.x;
      const dz = localPh.pos.z - proxyPool[i].pos.z;
      if (dx * dx + dz * dz < 64) {
        applyRemoteContact(localPh, proxyPool[i]);
      }
    }
  }

  // 5. Read back physics state, wall impacts & sparks
  for (let i = 0; i < count; i++) {
    const c = cars[i];
    if (!c.physics) continue;
    syncEntityFromPhysics(c, false);

    if (c.isLocal && c.physics.nitroJustActivated) {
      cameraCtrl.triggerShake(0.14);
      try { GameAudio.nitroIgnite(); } catch (_) { /* ignore */ }
    }

    const wallHit = c.physics.wallHit || 0;
    const carHit = c.physics.carHit || 0;
    const hit = Math.max(wallHit, carHit);
    if (hit > 1.2) {
      const strength = clamp(hit / 22, 0.1, 1);
      c.visual.sparks = Math.max(c.visual.sparks, strength);
      if (c.isLocal) {
        cameraCtrl.triggerShake(strength);
        try { GameAudio.impact(strength); } catch (_) { /* ignore */ }
      }
      if (commentary && race.phase === 'racing') {
        if (carHit >= wallHit && carHit > 4.5) {
          let nearest = null;
          let bestD2 = 42;
          for (let j = 0; j < count; j++) {
            const o = cars[j];
            if (o === c) continue;
            const dx = o.currPos.x - c.currPos.x;
            const dz = o.currPos.z - c.currPos.z;
            const d2 = dx * dx + dz * dz;
            if (d2 < bestD2) { bestD2 = d2; nearest = o; }
          }
          if (nearest) commentary.onCarHit(c, nearest, strength);
        } else if (wallHit > 5.5) {
          commentary.onWallHit(c, strength);
        }
      }
    } else {
      c.visual.sparks = Math.max(0, c.visual.sparks - dt * 3.5);
    }
  }
}

function sendMultiplayerState() {
  if (!race.isMultiplayer || !net || !net.connected || !race.localCar) return;
  const c = race.localCar;
  const pkt = scratchNetPacket;
  const now = getServerNow();

  pkt.p[0] = c.currPos.x; pkt.p[1] = c.currPos.y; pkt.p[2] = c.currPos.z;
  pkt.q[0] = c.currQuat.x; pkt.q[1] = c.currQuat.y; pkt.q[2] = c.currQuat.z; pkt.q[3] = c.currQuat.w;
  pkt.v = c.visual.speed;
  pkt.st = c.visual.steer;
  pkt.b = c.visual.brake;
  pkt.th = c.visual.throttle;
  pkt.r = c.rpm;
  pkt.g = c.gear;
  pkt.s = c.s;
  pkt.l = c.rawLap;
  pkt.dm = c.visual.damage;
  pkt.ni = c.isNitroActive ? 1 : 0;
  pkt.dr = c.isDrifting ? 1 : 0;
  pkt.t = now;

  if (race.isHost) {
    pkt.ai.length = 0;
    let aiSlot = 0;
    for (let i = 0; i < race.cars.length; i++) {
      const car = race.cars[i];
      if (!car.isAI || !car.physics) continue;
      const ap = scratchAiPackets[aiSlot++];
      ap.id = car.id;
      ap.p[0] = car.currPos.x; ap.p[1] = car.currPos.y; ap.p[2] = car.currPos.z;
      ap.q[0] = car.currQuat.x; ap.q[1] = car.currQuat.y; ap.q[2] = car.currQuat.z; ap.q[3] = car.currQuat.w;
      ap.v = car.visual.speed;
      ap.st = car.visual.steer;
      ap.b = car.visual.brake;
      ap.th = car.visual.throttle;
      ap.r = car.rpm;
      ap.g = car.gear;
      ap.s = car.s;
      ap.l = car.rawLap;
      ap.dm = car.visual.damage;
      ap.ni = car.isNitroActive ? 1 : 0;
      ap.dr = car.isDrifting ? 1 : 0;
      ap.t = now;
      pkt.ai.push(ap);
    }
  } else if (pkt.ai.length > 0) {
    pkt.ai.length = 0;
  }

  try {
    net.sendState(pkt);
  } catch (_) {
    // ignore transient ws send errors
  }
}

const _remoteTargetPos = new THREE.Vector3();
const _remoteTargetQuat = new THREE.Quaternion();

function updateRemoteCars(frameDt) {
  const now = performance.now();
  const posSmooth = 1 - Math.exp(-22 * Math.min(0.05, frameDt || 0.016));
  const rotSmooth = 1 - Math.exp(-18 * Math.min(0.05, frameDt || 0.016));

  for (let i = 0; i < race.cars.length; i++) {
    const c = race.cars[i];
    if (!c.isRemote || !c.interp) continue;

    const snap = c.interp.sample(now);
    if (!snap) continue;

    const prevX = c.renderPos.x;
    const prevZ = c.renderPos.z;
    if (snap.p) {
      _remoteTargetPos.set(snap.p[0], snap.p[1], snap.p[2]);
      const jumpDistSq = c.renderPos.distanceToSquared(_remoteTargetPos);
      // Snap only on first packet or large teleport/reset (>18m); otherwise glide smoothly!
      if (!c._remoteSynced || jumpDistSq > 324) {
        c.renderPos.copy(_remoteTargetPos);
        c._remoteSynced = true;
      } else {
        c.renderPos.lerp(_remoteTargetPos, posSmooth);
      }
    }
    if (snap.q) {
      _remoteTargetQuat.set(snap.q[0], snap.q[1], snap.q[2], snap.q[3]).normalize();
      if (c.renderQuat.dot(_remoteTargetQuat) < 0) {
        _remoteTargetQuat.set(-_remoteTargetQuat.x, -_remoteTargetQuat.y, -_remoteTargetQuat.z, -_remoteTargetQuat.w);
      }
      c.renderQuat.slerp(_remoteTargetQuat, rotSmooth);
    }

    if (frameDt > 0.0001) {
      c.vel.x = (c.renderPos.x - prevX) / frameDt;
      c.vel.z = (c.renderPos.z - prevZ) / frameDt;
    }

    scratchFwd.set(0, 0, 1).applyQuaternion(c.renderQuat);
    c.yaw = Math.atan2(scratchFwd.x, scratchFwd.z);

    c.visual.speed = snap.v || 0;
    c.visual.steer = snap.st || 0;
    c.visual.brake = snap.b || 0;
    c.visual.throttle = snap.th || 0;
    c.visual.damage = snap.dm || 0;
    c.visual.nitroActive = Boolean(snap.ni);
    c.visual.drifting = Boolean(snap.dr);
    c.isNitroActive = Boolean(snap.ni);
    c.isDrifting = Boolean(snap.dr);
    c.visual.wheelSpin += (c.visual.speed / WHEEL_RADIUS) * frameDt;
    c.visual.sparks = Math.max(0, c.visual.sparks - frameDt * 3.0);

    c.rpm = snap.r || 1500;
    c.gear = snap.g || 1;
    c.s = snap.s || 0;
    c.rawLap = snap.l || 0;
  }
}

// ============================================================================
// Excitement, World, Audio & Main Frame Loop
// ============================================================================

function computeExcitement(frameDt) {
  race.excitementPulse = Math.max(0, race.excitementPulse - frameDt * 0.22);
  race.cheerCooldown = Math.max(0, race.cheerCooldown - frameDt);

  if (race.phase === 'menu' || race.phase === 'lobby') {
    return 0.22;
  }

  let base = race.phase === 'countdown' ? 0.35 : 0.45;
  if (race.whiteFlagShown) base += 0.24;

  // Close pack racing bonus around focus car
  if (race.localCar) {
    const lp = race.localCar.renderPos;
    let closeCount = 0;
    for (let i = 0; i < race.cars.length; i++) {
      const c = race.cars[i];
      if (c === race.localCar) continue;
      const dx = c.renderPos.x - lp.x;
      const dz = c.renderPos.z - lp.z;
      if (dx * dx + dz * dz < 360) closeCount++;
    }
    base += Math.min(0.28, closeCount * 0.11);
  }

  const target = clamp(base + race.excitementPulse, 0, 1);
  race.excitement += (target - race.excitement) * Math.min(1, frameDt * 2.5);
  return race.excitement;
}

function updateAudioFrame() {
  if (!audioInitialized) return;
  try {
    GameAudio.updateListener(camera.position, camera.quaternion);
    GameAudio.crowd(race.excitement);

    if (race.cars.length === 0) return;

    // Always update local car + up to 5 closest other cars
    audioNearestBuf.length = 0;
    const camPos = camera.position;
    for (let i = 0; i < race.cars.length; i++) {
      const c = race.cars[i];
      if (c.isLocal) {
        GameAudio.updateCar(c.id, {
          pos: c.renderPos,
          rpm: c.rpm,
          throttle: c.visual.throttle,
          slip: c.slip,
          speed: c.visual.speed,
          isLocal: true,
        });
      } else {
        const dx = c.renderPos.x - camPos.x;
        const dy = c.renderPos.y - camPos.y;
        const dz = c.renderPos.z - camPos.z;
        c._camDistSq = dx * dx + dy * dy + dz * dz;
        audioNearestBuf.push(c);
      }
    }

    audioNearestBuf.sort((a, b) => a._camDistSq - b._camDistSq);
    const limit = Math.min(5, audioNearestBuf.length);
    for (let i = 0; i < limit; i++) {
      const c = audioNearestBuf[i];
      GameAudio.updateCar(c.id, {
        pos: c.renderPos,
        rpm: c.rpm,
        throttle: c.visual.throttle,
        slip: c.slip,
        speed: c.visual.speed,
        isLocal: false,
      });
    }
  } catch (_) {
    // keep frame loop resilient
  }
}

let lastFrameMs = 0;

function animate(nowMs) {
  requestAnimationFrame(animate);

  if (lastFrameMs === 0) lastFrameMs = nowMs;
  const rawDt = Math.max(0.0005, (nowMs - lastFrameMs) / 1000);
  lastFrameMs = nowMs;

  updateAdaptivePerformance(rawDt);

  const frameDt = Math.min(rawDt, MAX_FRAME_DT);
  race.elapsedTime += frameDt;

  // Sample input once per render frame
  const localSpeed = race.localCar ? race.localCar.visual.speed : 0;
  const inState = input.sample(frameDt, localSpeed);

  // Handle one-shot actions
  if (inState.actions.mute) {
    ensureAudioGestureInit();
    prefs.muted = !prefs.muted;
    savePrefs();
    syncSettingsUI();
    GameAudio.setMuted(prefs.muted);
    hud.setSettings({ muted: prefs.muted });
  }
  if (inState.actions.pause) {
    if (race.phase === 'racing' || race.phase === 'countdown') {
      togglePause();
    }
  }
  if (inState.actions.camera && !race.paused && (race.phase === 'racing' || race.phase === 'countdown' || race.phase === 'finished')) {
    const mode = cameraCtrl.cycleMode();
    prefs.camera = mode;
    savePrefs();
    hud.setSettings({ cameraLabel: cameraCtrl.getModeLabel() });
  }
  if (inState.actions.reset && !race.paused) {
    triggerTrackReset();
  }

  const inActiveRace = race.phase === 'countdown' || race.phase === 'racing' || race.phase === 'finished';
  const simPaused = race.paused && !race.isMultiplayer;

  if (inActiveRace) {
    // Countdown clock check
    if (race.phase === 'countdown' && !simPaused) {
      const clockNow = race.usesServerClock ? getServerNow() : performance.now();
      const remMs = race.startAtMs - clockNow;

      if (remMs <= 0) {
        triggerGreenFlag();
      } else {
        const lit = clamp(6 - Math.ceil(remMs / 1000), 1, 5);
        hud.setStartLights('red', lit);
        if (lit > race.lastBeepStep) {
          race.lastBeepStep = lit;
          try { GameAudio.countdownBeep(false); } catch (_) { /* ignore */ }
        }
      }
    }

    if (race.phase === 'racing' && !simPaused) {
      race.raceElapsed += frameDt;
      if (race.resetCooldown > 0) race.resetCooldown = Math.max(0, race.resetCooldown - frameDt);
    }

    // Fixed 120 Hz physics accumulator
    if (!simPaused) {
      race.accumulator += frameDt;
      let steps = 0;
      while (race.accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
        stepPhysics(FIXED_DT, inState);
        race.accumulator -= FIXED_DT;
        steps++;
      }
      if (steps === MAX_SUBSTEPS) {
        race.accumulator = 0;
      }
    }

    // Render interpolation for locally simulated cars
    const alpha = clamp(race.accumulator / FIXED_DT, 0, 1);
    for (let i = 0; i < race.cars.length; i++) {
      const c = race.cars[i];
      if (c.physics) {
        c.renderPos.lerpVectors(c.prevPos, c.currPos, alpha);
        c.renderQuat.slerpQuaternions(c.prevQuat, c.currQuat, alpha);
      }
    }

    // Snapshot interpolation for remote cars
    if (race.isMultiplayer) {
      updateRemoteCars(frameDt);
      race.netSendAccum += frameDt;
      if (race.netSendAccum >= NET_SEND_INTERVAL) {
        race.netSendAccum = 0;
        sendMultiplayerState();
      }
    }

    // Update Three.js car meshes, lap timings & standings
    for (let i = 0; i < race.cars.length; i++) {
      const c = race.cars[i];
      c.mesh.position.copy(c.renderPos);
      c.mesh.quaternion.copy(c.renderQuat);
      updateCarMesh(c.mesh, c.visual, frameDt);
      updateCarLapTiming(c);
    }

    updateStandingsAndGaps();

    // Anti-cheat Infield Grass Trap: 3-second auto-reset countdown + manual R prompt!
    if (race.phase === 'racing' && !race.paused) {
      for (let i = 0; i < race.cars.length; i++) {
        const c = race.cars[i];
        if (!c.physics || c.finished) continue;
        if (c.stuckInGrass) {
          if (c.isLocal && !c._grassRoastSent) {
            c._grassRoastSent = true;
            if (commentary && typeof commentary.onGrassStuck === 'function') {
              commentary.onGrassStuck(c);
            }
          }
          const rem = Math.max(0, 3.0 - (c.grassTimer || 0));
          if (rem <= 0) {
            resetCarToTrack(c, true);
          } else if (c.isLocal) {
            hud.showAlert(`STUCK IN GRASS — PRESS R TO RESET (${rem.toFixed(1)}S)`, false, 0.25);
          }
        } else {
          c._grassRoastSent = false;
        }
      }
    }

    // Wrong-way check for local car
    if (race.phase === 'racing' && race.localCar && !race.localCar.finished && !race.paused && !race.localCar.stuckInGrass) {
      const lc = race.localCar;
      if (Math.abs(lc.visual.speed) > 6) {
        centerAt(lc.s, scratchCenter);
        scratchFwd.set(0, 0, 1).applyQuaternion(lc.renderQuat);
        const dot = scratchFwd.x * scratchCenter.tx + scratchFwd.z * scratchCenter.tz;
        if (dot < -0.35) {
          hud.showAlert('WRONG WAY — TURN AROUND (OR PRESS R)', false, 0.35);
        }
      }
    }

    // Finish delay transition into Results screen
    if (race.finishDelayTimer > 0) {
      race.finishDelayTimer -= frameDt;
      if (race.finishDelayTimer <= 0 && race.phase !== 'finished') {
        showResultsScreen();
      }
    }

    // Throttled pylon update (~2 Hz)
    race.pylonAccum += frameDt;
    if (race.pylonAccum >= PYLON_UPDATE_INTERVAL && world && typeof world.setStandings === 'function') {
      race.pylonAccum = 0;
      pylonRowsBuf.length = 0;
      for (let i = 0; i < race.standings.length; i++) {
        const c = race.standings[i];
        pylonRowsBuf.push({ pos: i + 1, number: c.number, name: c.name });
      }
      try { world.setStandings(pylonRowsBuf); } catch (_) { /* ignore */ }
    }

    // Camera update
    cameraCtrl.update(frameDt, race.localCar);

    // HUD update
    hud.setStandingsVisible(inState.standings && !race.paused, race.standings, race.localCar ? race.localCar.id : null, race.totalLaps);
    hud.update(frameDt, {
      phase: race.phase,
      cars: race.cars,
      standings: race.standings,
      localCar: race.localCar,
      totalLaps: race.totalLaps,
      raceElapsed: race.raceElapsed,
      fps: fpsCtrl.fpsDisplay,
      isMultiplayer: race.isMultiplayer,
      rtt: net ? (net.rtt || 0) : 0,
    });
  if (commentary) {
    commentary.update(frameDt, {
      phase: race.phase,
      standings: race.standings,
      localCar: race.localCar,
      raceElapsed: race.raceElapsed,
    });
  }
  if (pickups && race.phase === 'racing') {
    pickups.update(frameDt, race.elapsedTime, race.cars, pickupCallbacks);
    // AI cars carrying a rocket opportunistically fire at a rival ahead after 1.5–3s
    for (let i = 0; i < race.cars.length; i++) {
      const c = race.cars[i];
      if (!c.isAI || !c.physics || !c.hasRocket || c.finished) continue;
      c.aiFireTimer -= frameDt;
      if (c.aiFireTimer <= 0) {
        const tgt = pickups.findTargetAhead(c, race.cars);
        if (tgt) {
          c.hasRocket = false;
          pickups.spawnRocket(c, tgt);
        } else {
          c.aiFireTimer = 1.2;
        }
      }
    }
  }
  } else {
    // Menu / Lobby atmospheric orbit camera
    cameraCtrl.update(frameDt, showcaseCar);
  }

  // World & Audio updates
  const excitement = computeExcitement(frameDt);
  worldInfoObj.cameraPos.copy(camera.position);
  if (race.localCar) {
    worldInfoObj.focusPos.copy(race.localCar.renderPos);
  } else if (showcaseCar) {
    worldInfoObj.focusPos.copy(showcaseCar.renderPos);
  } else {
    worldInfoObj.focusPos.set(0, 0, TRACK.radius);
  }
  worldInfoObj.excitement = excitement;
  worldInfoObj.flag = race.flag;

  if (world && typeof world.update === 'function') {
    world.update(frameDt, race.elapsedTime, worldInfoObj);
  }

  updateAudioFrame();
  renderer.render(scene, camera);
}

// ============================================================================
// Multiplayer Networking (Net.js Events & Lobby Actions)
// ============================================================================

async function ensureNetConnected() {
  if (!net) {
    setNetStatusText('Multiplayer module unavailable (Offline mode)', 'err');
    showMenuToast('Multiplayer server client is unavailable. Quick Race works fully offline!');
    return false;
  }
  if (net.connected) return true;

  setNetStatusText('Connecting to race server...', '');
  try {
    await net.connect();
    setNetStatusText('Connected to server', 'ok');
    return true;
  } catch (err) {
    setNetStatusText('Server unreachable (Offline)', 'err');
    showMenuToast('Could not connect to multiplayer server. Start server.py or play Quick Race offline!');
    return false;
  }
}

function bindNetEvents(client) {
  client.on('welcome', () => {
    setNetStatusText('Connected to server', 'ok');
  });

  client.on('error', (data) => {
    const msg = (data && data.msg) || 'Network error occurred.';
    if (race.phase === 'lobby') showLobbyToast(msg);
    else showMenuToast(msg);
  });

  client.on('room', (data) => {
    if (!data) return;
    roomState.inRoom = true;
    roomState.code = data.code || '';
    roomState.hostId = data.hostId || '';
    roomState.players = Array.isArray(data.players) ? data.players : [];
    roomState.laps = data.laps || 5;
    roomState.aiCount = typeof data.aiCount === 'number' ? data.aiCount : 7;
    roomState.state = data.state || 'lobby';

    const me = roomState.players.find((p) => p.id === client.id);
    roomState.ready = Boolean(me && me.ready);

    if (race.phase === 'menu' || race.phase === 'lobby') {
      race.phase = 'lobby';
      renderLobbyUI();
      showScreen('lobby');
    }
  });

  client.on('countdown', (data) => {
    const startAt = (data && typeof data.startAt === 'number')
      ? data.startAt
      : getServerNow() + 5000;
    startMultiplayerRace(startAt);
  });

  client.on('state', (pkt) => {
    if (!pkt || !race.isMultiplayer) return;

    // Push remote human car snapshot
    if (pkt.id && pkt.id !== (net ? net.id : '')) {
      const car = race.cars.find((c) => c.id === pkt.id);
      if (car && car.isRemote && car.interp) {
        car.interp.push(pkt);
      }
    }

    // Non-host receives host-simulated AI snapshots
    if (!race.isHost && Array.isArray(pkt.ai)) {
      for (let i = 0; i < pkt.ai.length; i++) {
        const aiPkt = pkt.ai[i];
        const aiCar = race.cars.find((c) => c.id === aiPkt.id);
        if (aiCar && aiCar.isRemote && aiCar.interp) {
          aiCar.interp.push(aiPkt);
        }
      }
    }
  });

  client.on('standings', () => {
    // Live positions are computed smoothly from interpolated lapProgress;
    // official server finish rows are applied via the 'finish' event.
  });

  client.on('finish', (data) => {
    if (data && Array.isArray(data.results)) {
      roomState.serverResults = data.results;
      if (race.phase === 'finished') {
        renderResultsTable();
      }
    }
  });

  client.on('left', (data) => {
    if (!data || !data.id) return;
    const idx = race.cars.findIndex((c) => c.id === data.id);
    if (idx !== -1) {
      const removed = race.cars[idx];
      if (removed.mesh && scene) scene.remove(removed.mesh);
      try { GameAudio.removeCar(removed.id); } catch (_) { /* ignore */ }
      race.cars.splice(idx, 1);
      race.standings = race.cars.slice();
    }
  });

  client.on('rocket', (data) => {
    if (!data || !pickups || race.phase !== 'racing') return;
    const shooter = race.cars.find((c) => c.id === data.fromId);
    const target = race.cars.find((c) => c.id === data.targetId) || (shooter ? pickups.findTargetAhead(shooter, race.cars) : null);
    if (shooter) {
      pickups.spawnRocket(shooter, target);
      if (target && target.isLocal) {
        hud.showAlert('INCOMING ROCKET!!', true, 1.8);
      }
    }
  });
}

function setRocketHudVisible(on) {
  if (dom.hudRocketBadge) dom.hudRocketBadge.classList.toggle('hidden', !on);
  if (dom.btnTouchRocket) dom.btnTouchRocket.classList.toggle('hidden', !on);
}

function fireLocalRocket() {
  if (race.phase !== 'racing' || race.paused || !race.localCar || !race.localCar.hasRocket || !pickups) return;
  const shooter = race.localCar;
  const target = pickups.findTargetAhead(shooter, race.cars);
  shooter.hasRocket = false;
  setRocketHudVisible(false);
  pickups.spawnRocket(shooter, target);
  try { GameAudio.rocketLaunch(); } catch (_) { /* ignore */ }
  hud.showAlert(target ? `🚀 ROCKET LOCKED ON ${target.name.toUpperCase()}!` : '🚀 ROCKET LAUNCHED!', true, 1.8);
  if (race.isMultiplayer && net && net.connected) {
    try { net.sendRocket(target ? target.id : ''); } catch (_) { /* ignore */ }
  }
}

const pickupCallbacks = {
  onPickup(car, kind) {
    if (kind === 'rocket') {
      car.hasRocket = true;
      if (car.isAI) car.aiFireTimer = 1.6 + Math.random() * 2.2;
      if (car.isLocal) {
        setRocketHudVisible(true);
        try { GameAudio.countdownBeep(false); } catch (_) { /* ignore */ }
        hud.showAlert('🚀 HOMING ROCKET READY — PRESS F OR CLICK!', true, 2.2);
      }
    } else if (kind === 'repair') {
      if (car.physics && typeof car.physics.repair === 'function') {
        car.physics.repair();
      }
      car.visual.damage = 0;
      if (car.isLocal) {
        try { GameAudio.repair(); } catch (_) { /* ignore */ }
        hud.showAlert('🔧 CHASSIS REPAIRED — 100% FRESH!', true, 2.2);
      }
      if (commentary) commentary.onRepair(car);
    }
  },
  onRocketImpact(shooter, victim) {
    if (!victim) return;
    if (victim.physics && typeof victim.physics.applyRocketHit === 'function') {
      victim.physics.applyRocketHit();
      victim.visual.damage = victim.physics.damage;
    } else {
      victim.visual.damage = Math.min(1, (victim.visual.damage || 0) + 0.36);
    }
    victim.visual.sparks = 1.0;
    if (victim.isLocal) {
      cameraCtrl.triggerShake(1.0);
      try { GameAudio.rocketHit(); } catch (_) { /* ignore */ }
      hud.showAlert(`💥 HIT BY ${shooter ? shooter.name.toUpperCase() : 'ROCKET'} — GRAB A GREEN REPAIR PAD!`, true, 2.6);
    } else if (shooter && shooter.isLocal) {
      try { GameAudio.rocketHit(); } catch (_) { /* ignore */ }
      hud.showAlert(`💥 DIRECT HIT ON ${victim.name.toUpperCase()}!`, true, 2.0);
    }
    if (commentary) commentary.onRocketHit(shooter, victim);
  },
};

function renderLobbyUI() {
  const isHost = Boolean(net && net.isHost);
  const humans = roomState.players.length;
  const maxAi = Math.max(0, MAX_CARS - humans);

  dom.lobbyCode.textContent = roomState.code || '----';
  dom.lobbyPlayerCount.textContent = `${humans} / 5 HUMANS`;

  // Players list
  const frag = document.createDocumentFragment();
  for (let i = 0; i < roomState.players.length; i++) {
    const p = roomState.players[i];
    const row = document.createElement('div');
    row.className = 'lobby-player-row';

    const sw = document.createElement('span');
    sw.className = 'player-swatch';
    sw.style.background = p.color || '#e81d38';

    const num = document.createElement('span');
    num.className = 'player-num';
    num.textContent = `#${p.number || 1}`;

    const name = document.createElement('span');
    name.className = 'player-name';
    name.textContent = p.name || 'Driver';

    row.append(sw, num, name);

    if (p.id === roomState.hostId) {
      const tag = document.createElement('span');
      tag.className = 'tag-host';
      tag.textContent = 'HOST';
      row.appendChild(tag);
    }

    const rdy = document.createElement('span');
    rdy.className = `tag-ready${p.ready ? ' is-ready' : ''}`;
    rdy.textContent = p.ready ? 'READY' : 'WAITING';
    row.appendChild(rdy);

    frag.appendChild(row);
  }
  dom.lobbyPlayers.textContent = '';
  dom.lobbyPlayers.appendChild(frag);

  // Host vs Guest controls
  dom.lobbyHostControls.classList.toggle('hidden', !isHost);
  dom.btnLobbyStart.classList.toggle('hidden', !isHost);
  dom.lobbySummary.classList.toggle('hidden', isHost);

  if (isHost) {
    dom.lobbyLaps.value = String(roomState.laps);
    dom.lobbyAi.max = String(maxAi);
    const clampedAi = Math.min(roomState.aiCount, maxAi);
    dom.lobbyAi.value = String(clampedAi);
    dom.lobbyAiVal.textContent = String(clampedAi);
  } else {
    dom.lobbySummary.textContent =
      `Race Length: ${roomState.laps} Laps • AI Fill: ${roomState.aiCount} Cars • Total Field: ${Math.min(MAX_CARS, humans + roomState.aiCount)} Cars. Waiting for host to start.`;
  }

  dom.btnLobbyReady.textContent = roomState.ready ? 'READY ✓ (CLICK TO UNREADY)' : 'MARK READY';
  dom.btnLobbyReady.classList.toggle('btn-ready-on', roomState.ready);
}

// ============================================================================
// UI Initialization & Event Binding
// ============================================================================

function populateLiveries() {
  dom.profileLiveryGrid.textContent = '';
  LIVERIES.forEach((liv, index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'livery-swatch';
    btn.style.background = liv.color;
    btn.title = `#${liv.number} ${liv.sponsor}`;
    btn.dataset.index = String(index);

    const stripe = document.createElement('span');
    stripe.className = 'swatch-stripe';
    stripe.style.background = `linear-gradient(125deg, transparent 58%, ${liv.accent || '#ffffff'} 58%, ${liv.accent || '#ffffff'} 74%, transparent 74%)`;

    const num = document.createElement('span');
    num.className = 'swatch-num';
    num.textContent = String(liv.number);

    btn.append(stripe, num);
    btn.addEventListener('click', () => {
      prefs.liveryIndex = index;
      prefs.color = liv.color;
      prefs.accent = liv.accent || '#ffffff';
      prefs.number = liv.number;
      prefs.sponsor = liv.sponsor || 'Voltline Energy';
      savePrefs();
      syncProfileUI();
      if (race.phase === 'menu' || race.phase === 'lobby') buildShowcaseCar();
    });
    dom.profileLiveryGrid.appendChild(btn);
  });
}

function syncProfileUI() {
  dom.profileName.value = prefs.name;
  dom.profileNumber.value = String(prefs.number);
  dom.profileColor.value = prefs.color;
  dom.profilePreviewNum.textContent = String(prefs.number);
  dom.profilePreviewBadge.style.background = prefs.color;
  dom.profilePreviewBadge.style.borderColor = prefs.accent || '#ffffff';
  dom.profilePreviewSponsor.textContent = prefs.sponsor;

  const swatches = dom.profileLiveryGrid.querySelectorAll('.livery-swatch');
  swatches.forEach((sw, idx) => {
    sw.classList.toggle('selected', idx === prefs.liveryIndex);
  });
}

function syncSettingsUI() {
  dom.setQuality.value = prefs.quality;
  dom.setUnits.value = prefs.units;
  dom.setCamera.value = prefs.camera;
  dom.setVolume.value = String(prefs.volume);
  dom.setVolumeVal.textContent = `${prefs.volume}%`;
  dom.setMuted.checked = Boolean(prefs.muted);
  dom.setFps.checked = Boolean(prefs.showFps);
}

function syncPauseSettingsUI() {
  dom.pauseQuality.value = prefs.quality;
  dom.pauseUnits.value = prefs.units;
  dom.pauseVolume.value = String(prefs.volume);
  dom.pauseVolumeVal.textContent = `${prefs.volume}%`;
  dom.pauseFps.checked = Boolean(prefs.showFps);
}

function onQualityChanged(val) {
  prefs.quality = val;
  savePrefs();
  applyQualityPreset(pickInitialQualityName(val));
  syncSettingsUI();
  syncPauseSettingsUI();
}

function onUnitsChanged(val) {
  prefs.units = val;
  savePrefs();
  if (hud) hud.setSettings({ units: val });
  syncSettingsUI();
  syncPauseSettingsUI();
}

function onVolumeChanged(val) {
  prefs.volume = clamp(parseInt(val, 10) || 0, 0, 100);
  savePrefs();
  ensureAudioGestureInit();
  GameAudio.setVolume(prefs.volume / 100);
  syncSettingsUI();
  syncPauseSettingsUI();
}

function onShowFpsChanged(checked) {
  prefs.showFps = Boolean(checked);
  savePrefs();
  if (hud) hud.setSettings({ showFps: prefs.showFps });
  syncSettingsUI();
  syncPauseSettingsUI();
}

function bindUI() {
  // First user gesture unlocks WebAudio
  const unlockAudio = () => ensureAudioGestureInit();
  window.addEventListener('pointerdown', unlockAudio, { once: true });
  window.addEventListener('keydown', unlockAudio, { once: true });

  // Tabs
  dom.menuTabs.forEach((btn) => {
    btn.addEventListener('click', () => switchMenuTab(btn.dataset.tab));
  });

  // Quick Race sliders & start
  dom.quickAi.addEventListener('input', () => {
    dom.quickAiVal.textContent = dom.quickAi.value;
  });
  dom.btnStartQuick.addEventListener('click', startQuickRace);

  // Create Room
  dom.createAi.addEventListener('input', () => {
    dom.createAiVal.textContent = dom.createAi.value;
  });
  dom.btnCreateRoom.addEventListener('click', async () => {
    ensureAudioGestureInit();
    if (!(await ensureNetConnected())) return;
    net.createRoom({
      name: prefs.name.trim() || 'Driver 1',
      color: prefs.color,
      number: clamp(parseInt(prefs.number, 10) || 24, 1, 99),
      password: dom.createPassword.value.trim(),
      laps: parseInt(dom.createLaps.value, 10) || 5,
      aiCount: clamp(parseInt(dom.createAi.value, 10) || 0, 0, 11),
    });
  });

  // Join Room
  dom.joinCode.addEventListener('input', () => {
    dom.joinCode.value = dom.joinCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  });
  dom.btnJoinRoom.addEventListener('click', async () => {
    ensureAudioGestureInit();
    const code = dom.joinCode.value.trim().toUpperCase();
    if (code.length !== 4) {
      showMenuToast('Please enter a valid 4-character room code.');
      return;
    }
    if (!(await ensureNetConnected())) return;
    net.joinRoom({
      code,
      password: dom.joinPassword.value.trim(),
      name: prefs.name.trim() || 'Driver 1',
      color: prefs.color,
      number: clamp(parseInt(prefs.number, 10) || 24, 1, 99),
    });
  });

  // Driver Profile
  dom.profileName.addEventListener('input', () => {
    prefs.name = dom.profileName.value.slice(0, 16) || 'Driver 1';
    savePrefs();
  });
  dom.profileNumber.addEventListener('change', () => {
    prefs.number = clamp(parseInt(dom.profileNumber.value, 10) || 24, 1, 99);
    savePrefs();
    syncProfileUI();
    if (race.phase === 'menu' || race.phase === 'lobby') buildShowcaseCar();
  });
  dom.profileColor.addEventListener('input', () => {
    prefs.color = dom.profileColor.value;
    prefs.liveryIndex = -1;
    savePrefs();
    syncProfileUI();
    if (race.phase === 'menu' || race.phase === 'lobby') buildShowcaseCar();
  });

  // Menu Settings
  dom.setQuality.addEventListener('change', () => onQualityChanged(dom.setQuality.value));
  if (dom.setAtmosphere) {
    dom.setAtmosphere.value = prefs.atmosphere || 'sunset2027';
    dom.setAtmosphere.addEventListener('change', () => {
      prefs.atmosphere = dom.setAtmosphere.value;
      savePrefs();
      if (world && typeof world.setAtmosphere === 'function') {
        world.setAtmosphere(prefs.atmosphere);
      }
    });
  }
  dom.setUnits.addEventListener('change', () => onUnitsChanged(dom.setUnits.value));
  dom.setCamera.addEventListener('change', () => {
    prefs.camera = dom.setCamera.value;
    savePrefs();
  });
  dom.setVolume.addEventListener('input', () => onVolumeChanged(dom.setVolume.value));
  dom.setMuted.addEventListener('change', () => {
    ensureAudioGestureInit();
    prefs.muted = dom.setMuted.checked;
    savePrefs();
    GameAudio.setMuted(prefs.muted);
    if (commentary) commentary.setMuted(prefs.muted);
    if (hud) hud.setSettings({ muted: prefs.muted });
  });
  dom.setFps.addEventListener('change', () => onShowFpsChanged(dom.setFps.checked));
  if (dom.setCommentary) {
    dom.setCommentary.checked = prefs.commentary !== false;
    dom.setCommentary.addEventListener('change', () => {
      prefs.commentary = dom.setCommentary.checked;
      savePrefs();
      if (commentary) commentary.setEnabled(prefs.commentary);
    });
  }

  // Lobby Controls
  dom.btnCopyInvite.addEventListener('click', async () => {
    const url = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(roomState.code)}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        throw new Error('clipboard unavailable');
      }
      showLobbyToast(`Invite link copied: ${url}`, true);
    } catch (_) {
      showLobbyToast(`Share code ${roomState.code} or URL: ${url}`, true);
    }
  });

  dom.lobbyLaps.addEventListener('change', () => {
    if (!net || !net.isHost) return;
    net.configure({
      laps: parseInt(dom.lobbyLaps.value, 10) || 5,
      aiCount: parseInt(dom.lobbyAi.value, 10) || 0,
    });
  });

  dom.lobbyAi.addEventListener('input', () => {
    dom.lobbyAiVal.textContent = dom.lobbyAi.value;
  });
  dom.lobbyAi.addEventListener('change', () => {
    if (!net || !net.isHost) return;
    net.configure({
      laps: parseInt(dom.lobbyLaps.value, 10) || 5,
      aiCount: parseInt(dom.lobbyAi.value, 10) || 0,
    });
  });

  dom.btnLobbyReady.addEventListener('click', () => {
    if (!net) return;
    roomState.ready = !roomState.ready;
    net.setReady(roomState.ready);
    renderLobbyUI();
  });

  dom.btnLobbyStart.addEventListener('click', () => {
    if (!net || !net.isHost) return;
    net.startRace(true);
  });

  dom.btnLobbyLeave.addEventListener('click', () => {
    exitToMenu(true);
  });

  // Pause Controls
  dom.btnPauseResume.addEventListener('click', () => togglePause(false));
  dom.btnPauseCam.addEventListener('click', () => {
    const mode = cameraCtrl.cycleMode();
    prefs.camera = mode;
    savePrefs();
    hud.setSettings({ cameraLabel: cameraCtrl.getModeLabel() });
  });
  dom.btnPauseRestart.addEventListener('click', () => {
    if (!race.isMultiplayer) startQuickRace();
  });
  dom.btnPauseLeave.addEventListener('click', () => exitToMenu(true));

  dom.pauseQuality.addEventListener('change', () => onQualityChanged(dom.pauseQuality.value));
  dom.pauseUnits.addEventListener('change', () => onUnitsChanged(dom.pauseUnits.value));
  dom.pauseVolume.addEventListener('input', () => onVolumeChanged(dom.pauseVolume.value));
  dom.pauseFps.addEventListener('change', () => onShowFpsChanged(dom.pauseFps.checked));

  // Results Controls
  dom.btnResultsAgain.addEventListener('click', () => {
    if (race.isMultiplayer) returnToLobbyFromResults();
    else startQuickRace();
  });
  dom.btnResultsMenu.addEventListener('click', () => exitToMenu(true));

  // Fire Homing Rocket via F key, Left Click on race canvas, or Mobile button!
  window.addEventListener('keydown', (e) => {
    if (e.code === 'KeyF' && !e.repeat && race.phase === 'racing' && !race.paused) {
      fireLocalRocket();
    }
  });
  if (dom.canvas) {
    dom.canvas.addEventListener('mousedown', (e) => {
      if (e.button === 0 && race.phase === 'racing' && !race.paused) {
        fireLocalRocket();
      }
    });
  }
  if (dom.btnTouchRocket) {
    dom.btnTouchRocket.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fireLocalRocket();
    });
  }

  // Pause automatically when browser tab is hidden
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (!race.isMultiplayer && (race.phase === 'racing' || race.phase === 'countdown') && !race.paused) {
        togglePause(true);
      }
    } else {
      lastFrameMs = performance.now();
    }
  });

  window.addEventListener('resize', () => {
    if (!renderer || !camera) return;
    camera.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  });
}

function checkInviteQueryParam() {
  try {
    const params = new URLSearchParams(window.location.search);
    const code = (params.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    if (code.length === 4) {
      dom.joinCode.value = code;
      switchMenuTab('join');
      showMenuToast(`Room invite "${code}" detected — customize your driver and click Join Room.`, true);
    }
  } catch (_) {
    // ignore malformed URLs
  }
}

// ============================================================================
// Boot Sequence
// ============================================================================

async function boot() {
  showScreen('loading');
  setLoading(15, 'Initializing input & HUD...');

  input = createInput();
  hud = new HudManager();
  commentary = new RaceCommentary();
  commentary.setEnabled(prefs.commentary !== false);
  commentary.setMuted(prefs.muted);
  commentary.setVolume(prefs.volume / 100);
  commentary.setDuckHandler((ducked) => {
    try { GameAudio.setDuck(ducked); } catch (_) { /* ignore */ }
  });
  populateLiveries();
  syncProfileUI();
  syncSettingsUI();
  bindUI();

  setLoading(35, 'Loading audio & multiplayer modules...');
  await loadOptionalModules();

  setLoading(55, 'Starting WebGL high-performance renderer...');
  const initQualityName = pickInitialQualityName(prefs.quality);
  const initQuality = QUALITY_PRESETS[initQualityName];

  renderer = new THREE.WebGLRenderer({
    canvas: dom.canvas,
    antialias: initQuality.antialias,
    powerPreference: 'high-performance',
  });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = initQuality.shadows;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  currentPixelRatio = Math.min(window.devicePixelRatio || 1, initQuality.pixelRatioCap);
  renderer.setPixelRatio(currentPixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(
    62,
    window.innerWidth / Math.max(1, window.innerHeight),
    0.25,
    initQuality.drawDistance
  );
  cameraCtrl = new CameraController(camera);

  setLoading(78, 'Constructing 2-mile banked superspeedway...');
  activeQualityName = initQuality.name;
  world = new World(scene, renderer, initQuality);
  if (typeof world.setAtmosphere === 'function') {
    world.setAtmosphere(prefs.atmosphere || 'sunset2027');
  }
  pickups = new PickupManager(scene);

  setLoading(94, 'Rolling stock car onto pole position...');
  buildShowcaseCar();
  cameraCtrl.setMode('menu', true);

  setLoading(100, 'Green flag ready!');
  checkInviteQueryParam();
  showScreen('menu');

  lastFrameMs = performance.now();
  requestAnimationFrame(animate);
}

boot().catch((err) => {
  console.error('[Oval Thunder] Boot failed:', err);
  setLoading(100, `Failed to initialize 3D engine: ${err && err.message ? err.message : err}`);
});
