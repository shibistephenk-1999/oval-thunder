/**
 * net.js — Multiplayer WebSocket client & remote-car snapshot interpolator for Oval Thunder.
 *
 * Exports:
 *   1. `Net` class — WebSocket connection manager, room/race RPC, clock sync, 30 Hz state sender.
 *      Methods:
 *        - connect(url?)                                 Auto ws/wss to same-origin `/ws`, with reconnect backoff.
 *        - disconnect()                                  Close socket and stop auto-reconnect.
 *        - on(type, cb) -> unsubscribeFn                 Subscribe to server & lifecycle events.
 *        - off(type, cb)                                 Unsubscribe listener.
 *        - createRoom({ name, color, number, password, laps, aiCount })
 *        - joinRoom({ code, password, name, color, number })
 *        - leaveRoom()
 *        - setReady(ready)
 *        - configure({ laps, aiCount })                  Host only.
 *        - startRace(force?)                             Host only.
 *        - returnToLobby()                               Host only.
 *        - sendState(packet) -> boolean                  Throttled to 30 Hz; compacts floats to 2–3 decimals.
 *        - sendLap({ lap, time })
 *        - sendFinish({ time })
 *        - serverNow() -> number                         Estimated server epoch time (ms) via NTP-style sync.
 *      Getters:
 *        - id, roomCode, isHost, connected, rtt, clockOffset, room
 *      Events emitted via `on(type, cb)`:
 *        - Server events: 'welcome', 'room', 'error', 'countdown', 'state', 'standings', 'finish', 'left'
 *        - Lifecycle events: 'open', 'close'
 *
 *   2. `createInterpolator(options?)` — Buffered snapshot interpolator for remote cars & AI.
 *      Options (all optional):
 *        - delayMs          {number} Playback interpolation delay in ms (default: 100)
 *        - maxExtrapolateMs {number} Max dead-reckoning extrapolation on packet loss in ms (default: 250)
 *        - maxBuffer        {number} Max snapshots retained per car (default: 20)
 *      Returned API:
 *        - push(id, packet, nowMs?)   Add a received state packet `{ p, q, v, st, b, th, r, g, s, l, dm, t? }`
 *                                     for car `id`. Accepts `p`/`q` as arrays or `{x,y,z[,w]}` objects.
 *        - sample(id, nowMs?, out?)   Sample interpolated state at `(nowMs - delayMs)`. Returns `null` if
 *                                     no snapshots exist for `id`, otherwise:
 *                                     `{ pos:{x,y,z}, quat:{x,y,z,w}, vel:{x,y,z}, yaw, speed, steer,
 *                                        brake, throttle, rpm, gear, s, lap, damage, extrapolating, ageMs }`.
 *                                     Slerps quaternions along the shortest arc; linearly extrapolates
 *                                     position up to `maxExtrapolateMs` during packet loss.
 *        - remove(id)                 Drop buffered snapshots for car `id` (e.g. on 'left').
 *        - clear()                    Drop all buffered cars (e.g. on room leave / race reset).
 *        - has(id) -> boolean
 *        - ids() -> string[]
 */

import { TRACK } from './track.js';

const STATE_SEND_INTERVAL_MS = 1000 / 30; // 30 Hz
const PING_INTERVAL_MS = 5000;
const INITIAL_PING_BURST = 3;
const INITIAL_PING_GAP_MS = 400;
const CLOCK_WINDOW_SIZE = 8;

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15000;

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function round3(v) {
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
}

function roundInt(v, fallback = 0) {
  return Number.isFinite(v) ? Math.round(v) : fallback;
}

function readVec3(p) {
  if (Array.isArray(p) && p.length >= 3) {
    return [Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0];
  }
  if (p && typeof p === 'object') {
    return [Number(p.x) || 0, Number(p.y) || 0, Number(p.z) || 0];
  }
  return [0, 0, 0];
}

function readQuat(q) {
  let x = 0, y = 0, z = 0, w = 1;
  if (Array.isArray(q) && q.length >= 4) {
    x = Number(q[0]) || 0;
    y = Number(q[1]) || 0;
    z = Number(q[2]) || 0;
    w = Number(q[3]);
    if (!Number.isFinite(w)) w = 1;
  } else if (q && typeof q === 'object') {
    x = Number(q.x) || 0;
    y = Number(q.y) || 0;
    z = Number(q.z) || 0;
    w = Number(q.w);
    if (!Number.isFinite(w)) w = 1;
  }
  const len = Math.hypot(x, y, z, w);
  if (len > 1e-6) {
    return [x / len, y / len, z / len, w / len];
  }
  return [0, 0, 0, 1];
}

function compactCarFields(packet) {
  const p = readVec3(packet.p || packet.pos);
  const q = readQuat(packet.q || packet.quat);
  const out = {
    p: [round2(p[0]), round2(p[1]), round2(p[2])],
    q: [round3(q[0]), round3(q[1]), round3(q[2]), round3(q[3])],
    v: round2(packet.v ?? packet.speed ?? 0),
    st: round2(packet.st ?? packet.steer ?? 0),
    b: round2(packet.b ?? packet.brake ?? 0),
    th: round2(packet.th ?? packet.throttle ?? 0),
    r: roundInt(packet.r ?? packet.rpm ?? 0),
    g: roundInt(packet.g ?? packet.gear ?? 1, 1),
    s: round2(packet.s ?? 0),
    l: roundInt(packet.l ?? packet.lap ?? 0),
    dm: round2(packet.dm ?? packet.damage ?? 0),
    ni: packet.ni ? 1 : 0,
    dr: packet.dr ? 1 : 0,
  };
  return out;
}

function compactStatePacket(packet) {
  const out = compactCarFields(packet);
  out.type = 'state';
  out.t = roundInt(packet.t ?? Date.now(), Date.now());
  if (Array.isArray(packet.ai) && packet.ai.length > 0) {
    const aiArr = [];
    const limit = Math.min(packet.ai.length, 11);
    for (let i = 0; i < limit; i++) {
      const item = packet.ai[i];
      if (!item || !item.id) continue;
      const c = compactCarFields(item);
      c.id = String(item.id);
      if (item.name !== undefined) c.name = String(item.name);
      if (item.number !== undefined) c.number = roundInt(item.number, 20);
      if (item.color !== undefined) c.color = String(item.color);
      aiArr.push(c);
    }
    if (aiArr.length > 0) {
      out.ai = aiArr;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Net Class
// ---------------------------------------------------------------------------

export class Net {
  constructor() {
    this._ws = null;
    this._url = null;
    this._shouldReconnect = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;

    this._listeners = new Map(); // type -> Set<cb>
    this._pendingQueue = [];     // queued control messages while connecting

    this._id = null;
    this._room = null;
    this._lastStateSendMs = 0;

    // Clock synchronization
    this._clockOffset = 0;       // serverTime - Date.now()
    this._rtt = 0;
    this._clockSamples = [];     // [{ rtt, offset }]
    this._pingTimer = null;
    this._burstTimers = [];
  }

  get id() {
    return this._id;
  }

  get roomCode() {
    return this._room ? this._room.code : null;
  }

  get room() {
    return this._room;
  }

  get isHost() {
    return Boolean(this._id && this._room && this._room.hostId === this._id);
  }

  get connected() {
    return Boolean(this._ws && this._ws.readyState === WebSocket.OPEN);
  }

  get rtt() {
    return this._rtt;
  }

  get clockOffset() {
    return this._clockOffset;
  }

  /** Estimated current server epoch time in milliseconds. */
  serverNow() {
    return Date.now() + this._clockOffset;
  }

  /** Subscribe to an event type. Returns an unsubscribe function. */
  on(type, cb) {
    if (typeof cb !== 'function') return () => {};
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(cb);
    return () => this.off(type, cb);
  }

  off(type, cb) {
    const set = this._listeners.get(type);
    if (set) {
      set.delete(cb);
      if (set.size === 0) this._listeners.delete(type);
    }
  }

  _emit(type, payload) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(payload);
      } catch (err) {
        console.error(`[Net] listener error for "${type}":`, err);
      }
    }
  }

  connect(url) {
    if (url) {
      this._url = url;
    } else if (!this._url) {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      this._url = `${proto}//${location.host}/ws`;
    }

    this._shouldReconnect = true;
    this._clearReconnectTimer();

    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }

    if (!this._ws || this._ws.readyState !== WebSocket.CONNECTING) {
      this._openSocket();
    }

    const ws = this._ws;
    if (!ws) {
      return Promise.reject(new Error('WebSocket unavailable'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Connection timed out'));
      }, 4500);
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onFail = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('WebSocket connection failed'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onFail);
        ws.removeEventListener('close', onFail);
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onFail, { once: true });
      ws.addEventListener('close', onFail, { once: true });
    });
  }

  disconnect() {
    this._shouldReconnect = false;
    this._clearReconnectTimer();
    this._stopPingLoop();
    this._pendingQueue.length = 0;
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try {
        ws.close(1000, 'Client disconnect');
      } catch (_) {}
    }
    this._room = null;
  }

  _openSocket() {
    let ws;
    try {
      ws = new WebSocket(this._url);
    } catch (err) {
      console.error('[Net] WebSocket creation failed:', err);
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;

    ws.addEventListener('open', () => {
      if (this._ws !== ws) return;
      this._reconnectAttempt = 0;
      this._emit('open', {});
      this._startPingLoop();
      this._flushQueue();
    });

    ws.addEventListener('message', (ev) => {
      if (this._ws !== ws) return;
      if (typeof ev.data !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (_) {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      this._handleMessage(msg);
    });

    ws.addEventListener('close', (ev) => {
      if (this._ws !== ws) return;
      this._ws = null;
      this._stopPingLoop();
      this._room = null;
      this._emit('close', { code: ev.code, reason: ev.reason });
      if (this._shouldReconnect) {
        this._scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // 'close' event will follow and handle reconnection
    });
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _scheduleReconnect() {
    this._clearReconnectTimer();
    const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, this._reconnectAttempt));
    const jitter = exp * (0.8 + Math.random() * 0.4);
    this._reconnectAttempt++;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._shouldReconnect) {
        this._openSocket();
      }
    }, Math.round(jitter));
  }

  _startPingLoop() {
    this._stopPingLoop();
    this._sendPing();
    for (let i = 1; i < INITIAL_PING_BURST; i++) {
      const tid = setTimeout(() => this._sendPing(), i * INITIAL_PING_GAP_MS);
      this._burstTimers.push(tid);
    }
    this._pingTimer = setInterval(() => this._sendPing(), PING_INTERVAL_MS);
  }

  _stopPingLoop() {
    if (this._pingTimer !== null) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    for (const tid of this._burstTimers) clearTimeout(tid);
    this._burstTimers.length = 0;
  }

  _sendPing() {
    if (!this.connected) return;
    this._sendRaw({ type: 'ping', t: Date.now() });
  }

  _updateClockSync(tSent, serverTime) {
    const now = Date.now();
    const rtt = Math.max(0, now - tSent);
    const offset = serverTime + rtt * 0.5 - now;

    this._clockSamples.push({ rtt, offset });
    if (this._clockSamples.length > CLOCK_WINDOW_SIZE) {
      this._clockSamples.shift();
    }

    // Use the lowest-RTT half of samples (SNTP-style) to reject network spikes
    const sorted = [...this._clockSamples].sort((a, b) => a.rtt - b.rtt);
    const keep = Math.max(1, Math.ceil(sorted.length / 2));
    let sumOffset = 0;
    let sumRtt = 0;
    for (let i = 0; i < keep; i++) {
      sumOffset += sorted[i].offset;
      sumRtt += sorted[i].rtt;
    }
    this._clockOffset = sumOffset / keep;
    this._rtt = Math.round(sumRtt / keep);
  }

  _handleMessage(msg) {
    const { type } = msg;

    if (type === 'pong') {
      if (Number.isFinite(msg.t) && Number.isFinite(msg.serverTime)) {
        this._updateClockSync(msg.t, msg.serverTime);
      }
      return;
    }

    if (type === 'welcome') {
      this._id = msg.id;
      if (Number.isFinite(msg.serverTime) && this._clockSamples.length === 0) {
        this._clockOffset = msg.serverTime - Date.now();
      }
      this._emit('welcome', msg);
      return;
    }

    if (type === 'room') {
      this._room = msg;
      this._emit('room', msg);
      return;
    }

    if (type === 'left') {
      if (msg.id === this._id) {
        this._room = null;
      }
      this._emit('left', msg);
      return;
    }

    this._emit(type, msg);
  }

  _sendRaw(obj) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this._ws.send(JSON.stringify(obj));
      return true;
    } catch (_) {
      return false;
    }
  }

  _sendControl(obj) {
    if (this.connected) {
      return this._sendRaw(obj);
    }
    if (this._ws && this._ws.readyState === WebSocket.CONNECTING) {
      if (this._pendingQueue.length < 16) {
        this._pendingQueue.push(obj);
      }
      return true;
    }
    return false;
  }

  _flushQueue() {
    while (this._pendingQueue.length > 0 && this.connected) {
      this._sendRaw(this._pendingQueue.shift());
    }
  }

  createRoom({ name, color, number, password = '', laps = 5, aiCount = 7 } = {}) {
    return this._sendControl({
      type: 'createRoom',
      name,
      color,
      number,
      password,
      laps,
      aiCount,
    });
  }

  joinRoom({ code, password = '', name, color, number } = {}) {
    return this._sendControl({
      type: 'joinRoom',
      code,
      password,
      name,
      color,
      number,
    });
  }

  leaveRoom() {
    this._room = null;
    return this._sendControl({ type: 'leaveRoom' });
  }

  setReady(ready) {
    return this._sendControl({ type: 'setReady', ready: Boolean(ready) });
  }

  configure({ laps, aiCount } = {}) {
    const msg = { type: 'configure' };
    if (laps !== undefined) msg.laps = laps;
    if (aiCount !== undefined) msg.aiCount = aiCount;
    return this._sendControl(msg);
  }

  startRace(force = false) {
    const msg = { type: 'startRace' };
    if (force) msg.force = true;
    return this._sendControl(msg);
  }

  returnToLobby() {
    return this._sendControl({ type: 'returnToLobby' });
  }

  /** Send local car state (and optional host AI array). Throttled internally to 30 Hz. */
  sendState(packet) {
    if (!this.connected || !packet) return false;
    const now = performance.now();
    if (now - this._lastStateSendMs < STATE_SEND_INTERVAL_MS) {
      return false;
    }
    this._lastStateSendMs = now;
    return this._sendRaw(compactStatePacket(packet));
  }

  sendLap({ lap, time } = {}) {
    return this._sendControl({
      type: 'lap',
      lap: roundInt(lap, 0),
      time: round3(time ?? 0),
    });
  }

  sendFinish({ time } = {}) {
    return this._sendControl({
      type: 'finish',
      time: round3(time ?? 0),
    });
  }

  sendRocket(targetId = '') {
    return this._sendControl({
      type: 'rocket',
      targetId: String(targetId || ''),
    });
  }
}

// ---------------------------------------------------------------------------
// Remote Car Snapshot Interpolator
// ---------------------------------------------------------------------------

function slerpQuat(a, b, t, out) {
  let ax = a[0], ay = a[1], az = a[2], aw = a[3];
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];

  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }

  let rx, ry, rz, rw;
  if (dot > 0.9995) {
    // Nearly identical orientations: normalized linear interpolation
    rx = ax + (bx - ax) * t;
    ry = ay + (by - ay) * t;
    rz = az + (bz - az) * t;
    rw = aw + (bw - aw) * t;
  } else {
    const clamped = Math.min(1, dot);
    const theta0 = Math.acos(clamped);
    const sin0 = Math.sin(theta0);
    const theta = theta0 * t;
    const s0 = Math.sin(theta0 - theta) / sin0;
    const s1 = Math.sin(theta) / sin0;
    rx = ax * s0 + bx * s1;
    ry = ay * s0 + by * s1;
    rz = az * s0 + bz * s1;
    rw = aw * s0 + bw * s1;
  }

  const len = Math.hypot(rx, ry, rz, rw);
  if (len > 1e-6) {
    out.x = rx / len;
    out.y = ry / len;
    out.z = rz / len;
    out.w = rw / len;
  } else {
    out.x = 0; out.y = 0; out.z = 0; out.w = 1;
  }
}

/** Extract heading yaw from unit quaternion (+Z forward, +Y up: forward = (sin yaw, 0, cos yaw)). */
function yawFromQuat(q) {
  const fx = 2 * (q.x * q.z + q.w * q.y);
  const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
  return Math.atan2(fx, fz);
}

/** Forward unit vector (x, y, z) from quaternion array [x,y,z,w] (+Z forward). */
function forwardFromQuatArr(q) {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  return [
    2 * (x * z + w * y),
    2 * (y * z - w * x),
    1 - 2 * (x * x + y * y),
  ];
}

function lerpWrapS(s1, s2, alpha) {
  const L = TRACK.length;
  let ds = s2 - s1;
  if (ds > L * 0.5) ds -= L;
  else if (ds < -L * 0.5) ds += L;
  let s = (s1 + ds * alpha) % L;
  if (s < 0) s += L;
  return s;
}

function ensureOut(out) {
  if (!out) {
    return {
      pos: { x: 0, y: 0, z: 0 },
      quat: { x: 0, y: 0, z: 0, w: 1 },
      vel: { x: 0, y: 0, z: 0 },
      yaw: 0,
      speed: 0,
      steer: 0,
      brake: 0,
      throttle: 0,
      rpm: 0,
      gear: 1,
      s: 0,
      lap: 0,
      damage: 0,
      extrapolating: false,
      ageMs: 0,
    };
  }
  if (!out.pos) out.pos = { x: 0, y: 0, z: 0 };
  if (!out.quat) out.quat = { x: 0, y: 0, z: 0, w: 1 };
  if (!out.vel) out.vel = { x: 0, y: 0, z: 0 };
  return out;
}

export function createInterpolator({ delayMs = 115, maxExtrapolateMs = 220, maxBuffer = 24 } = {}) {
  const tracks = new Map(); // id -> { samples: [] }

  function push(id, packet, nowMs = performance.now()) {
    if (!id || !packet) return;

    const p = readVec3(packet.p || packet.pos);
    const q = readQuat(packet.q || packet.quat);
    const speed = Number(packet.v ?? packet.speed ?? 0) || 0;
    const senderT = Number.isFinite(packet.t) ? packet.t : null;

    let entry = tracks.get(id);
    if (!entry) {
      entry = { samples: [] };
      tracks.set(id, entry);
    }

    const samples = entry.samples;
    let time = nowMs;
    let vx = 0, vy = 0, vz = 0;

    if (samples.length > 0) {
      const prev = samples[samples.length - 1];
      if (senderT !== null && prev.senderT !== null) {
        const dtSender = senderT - prev.senderT;
        if (dtSender <= 0 && dtSender > -5000) {
          // Out-of-order or duplicate older packet: ignore
          return;
        }
        if (dtSender > 0) {
          const expected = prev.time + Math.min(dtSender, 500);
          // Smoothly pull toward local arrival clock to counter jitter without drifting
          time = Math.abs(expected - nowMs) > 150 ? nowMs : expected * 0.9 + nowMs * 0.1;
        }
      }
      if (time <= prev.time) {
        time = prev.time + 1;
      }

      const dtSec = (time - prev.time) / 1000;
      const fwd = forwardFromQuatArr(q);
      if (dtSec > 0.015 && dtSec < 0.8) {
        const rawVx = (p[0] - prev.p[0]) / dtSec;
        const rawVy = (p[1] - prev.p[1]) / dtSec;
        const rawVz = (p[2] - prev.p[2]) / dtSec;
        const rawMag = Math.hypot(rawVx, rawVy, rawVz);
        const maxPlausible = Math.max(Math.abs(speed) * 1.35 + 12, 25);
        // Clamp velocity spikes from bunched TCP/WebSocket packet arrivals so remote cars never warp
        if (rawMag > maxPlausible && rawMag > 1e-4) {
          const sc = maxPlausible / rawMag;
          vx = rawVx * sc; vy = rawVy * sc; vz = rawVz * sc;
        } else {
          vx = rawVx; vy = rawVy; vz = rawVz;
        }
      } else {
        vx = fwd[0] * speed;
        vy = fwd[1] * speed;
        vz = fwd[2] * speed;
      }
    } else {
      const fwd = forwardFromQuatArr(q);
      vx = fwd[0] * speed;
      vy = fwd[1] * speed;
      vz = fwd[2] * speed;
    }

    samples.push({
      time,
      senderT,
      p,
      q,
      vel: [vx, vy, vz],
      speed,
      steer: Number(packet.st ?? packet.steer ?? 0) || 0,
      brake: Number(packet.b ?? packet.brake ?? 0) || 0,
      throttle: Number(packet.th ?? packet.throttle ?? 0) || 0,
      rpm: Number(packet.r ?? packet.rpm ?? 0) || 0,
      gear: Number(packet.g ?? packet.gear ?? 1) || 1,
      s: Number(packet.s ?? 0) || 0,
      lap: Number(packet.l ?? packet.lap ?? 0) || 0,
      damage: Number(packet.dm ?? packet.damage ?? 0) || 0,
      ni: packet.ni ? 1 : 0,
      dr: packet.dr ? 1 : 0,
    });

    if (samples.length > maxBuffer) {
      samples.splice(0, samples.length - maxBuffer);
    }
  }

  function sample(id, nowMs = performance.now(), out = null) {
    const entry = tracks.get(id);
    if (!entry || entry.samples.length === 0) return null;

    const samples = entry.samples;
    const renderTime = nowMs - delayMs;
    const res = ensureOut(out);
    const last = samples[samples.length - 1];
    res.ageMs = Math.max(0, nowMs - last.time);

    // Case 1: renderTime is at or before our oldest sample
    if (renderTime <= samples[0].time) {
      const a = samples[0];
      res.pos.x = a.p[0]; res.pos.y = a.p[1]; res.pos.z = a.p[2];
      res.quat.x = a.q[0]; res.quat.y = a.q[1]; res.quat.z = a.q[2]; res.quat.w = a.q[3];
      res.vel.x = a.vel[0]; res.vel.y = a.vel[1]; res.vel.z = a.vel[2];
      res.yaw = yawFromQuat(res.quat);
      res.speed = a.speed;
      res.steer = a.steer;
      res.brake = a.brake;
      res.throttle = a.throttle;
      res.rpm = a.rpm;
      res.gear = a.gear;
      res.s = a.s;
      res.lap = a.lap;
      res.damage = a.damage;
      res.ni = a.ni;
      res.dr = a.dr;
      res.extrapolating = false;
      return res;
    }

    // Case 2: renderTime is past our newest sample -> extrapolate up to maxExtrapolateMs
    if (renderTime >= last.time) {
      const extraMs = Math.min(renderTime - last.time, maxExtrapolateMs);
      const dt = extraMs / 1000;
      res.pos.x = last.p[0] + last.vel[0] * dt;
      res.pos.y = last.p[1] + last.vel[1] * dt;
      res.pos.z = last.p[2] + last.vel[2] * dt;
      res.quat.x = last.q[0]; res.quat.y = last.q[1]; res.quat.z = last.q[2]; res.quat.w = last.q[3];
      res.vel.x = last.vel[0]; res.vel.y = last.vel[1]; res.vel.z = last.vel[2];
      res.yaw = yawFromQuat(res.quat);
      res.speed = last.speed;
      res.steer = last.steer;
      res.brake = last.brake;
      res.throttle = last.throttle;
      res.rpm = last.rpm;
      res.gear = last.gear;
      res.s = ((last.s + last.speed * dt) % TRACK.length + TRACK.length) % TRACK.length;
      res.lap = last.lap;
      res.damage = last.damage;
      res.ni = last.ni;
      res.dr = last.dr;
      res.extrapolating = (renderTime - last.time) > 1;
      return res;
    }

    // Case 3: bracket renderTime between samples[i] and samples[i + 1]
    let idx = samples.length - 2;
    while (idx > 0 && samples[idx].time > renderTime) {
      idx--;
    }
    const a = samples[idx];
    const b = samples[idx + 1];
    const span = b.time - a.time;
    const t = span > 1e-4 ? Math.min(1, Math.max(0, (renderTime - a.time) / span)) : 1;

    res.pos.x = a.p[0] + (b.p[0] - a.p[0]) * t;
    res.pos.y = a.p[1] + (b.p[1] - a.p[1]) * t;
    res.pos.z = a.p[2] + (b.p[2] - a.p[2]) * t;
    slerpQuat(a.q, b.q, t, res.quat);
    res.vel.x = a.vel[0] + (b.vel[0] - a.vel[0]) * t;
    res.vel.y = a.vel[1] + (b.vel[1] - a.vel[1]) * t;
    res.vel.z = a.vel[2] + (b.vel[2] - a.vel[2]) * t;
    res.yaw = yawFromQuat(res.quat);
    res.speed = a.speed + (b.speed - a.speed) * t;
    res.steer = a.steer + (b.steer - a.steer) * t;
    res.brake = a.brake + (b.brake - a.brake) * t;
    res.throttle = a.throttle + (b.throttle - a.throttle) * t;
    res.rpm = a.rpm + (b.rpm - a.rpm) * t;
    res.gear = t < 0.5 ? a.gear : b.gear;
    res.s = lerpWrapS(a.s, b.s, t);
    res.lap = t < 0.5 ? a.lap : b.lap;
    res.damage = a.damage + (b.damage - a.damage) * t;
    res.ni = t < 0.5 ? a.ni : b.ni;
    res.dr = t < 0.5 ? a.dr : b.dr;
    res.extrapolating = false;

    // Trim old samples well behind renderTime (keep one anchor before idx)
    if (idx > 2) {
      samples.splice(0, idx - 1);
    }

    return res;
  }

  function remove(id) {
    tracks.delete(id);
  }

  function clear() {
    tracks.clear();
  }

  function has(id) {
    return tracks.has(id);
  }

  function ids() {
    return [...tracks.keys()];
  }

  return { push, sample, remove, clear, has, ids };
}
