/**
 * hud.js — Broadcast telemetry HUD, minimap, leaderboard, start lights & banners.
 *
 * DOM text updates are throttled (~15 Hz) with string-change caching and pooled
 * leaderboard nodes to avoid layout thrashing or GC spikes during 120 FPS racing.
 * The minimap canvas updates smoothly every frame from a pre-rendered track layer.
 */

import { sampleCenterline, centerAt } from './track.js';

const MPH_PER_MS = 2.23693629;
const KMH_PER_MS = 3.6;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function formatLapTime(seconds) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return '--:--.---';
  }
  const mins = Math.floor(seconds / 60);
  const rem = seconds - mins * 60;
  const whole = Math.floor(rem);
  const ms = Math.floor((rem - whole) * 1000);
  const secStr = whole < 10 ? '0' + whole : '' + whole;
  const msStr = ms < 10 ? '00' + ms : ms < 100 ? '0' + ms : '' + ms;
  return `${mins}:${secStr}.${msStr}`;
}

export function formatGap(seconds, signPrefix = '+') {
  if (seconds == null || !Number.isFinite(seconds)) return '--';
  if (Math.abs(seconds) < 0.005) return '0.00s';
  if (Math.abs(seconds) >= 60) {
    const m = Math.floor(Math.abs(seconds) / 60);
    const s = (Math.abs(seconds) - m * 60).toFixed(1);
    return `${signPrefix}${m}m${s}s`;
  }
  return `${signPrefix}${Math.abs(seconds).toFixed(2)}s`;
}

export class HudManager {
  constructor() {
    this.root = document.getElementById('hud');

    // Cache DOM refs
    this.elPos = document.getElementById('hud-pos');
    this.elTotalCars = document.getElementById('hud-total-cars');
    this.elLap = document.getElementById('hud-lap');
    this.elTotalLaps = document.getElementById('hud-total-laps');
    this.elLapCur = document.getElementById('hud-lap-current');
    this.elLapLast = document.getElementById('hud-lap-last');
    this.elLapBest = document.getElementById('hud-lap-best');
    this.elGapAhead = document.getElementById('hud-gap-ahead');
    this.elGapBehind = document.getElementById('hud-gap-behind');

    this.elSpeed = document.getElementById('hud-speed');
    this.elUnit = document.getElementById('hud-unit');
    this.elGear = document.getElementById('hud-gear');
    this.elSpeedArc = document.getElementById('hud-speed-arc');
    this.elRpmFill = document.getElementById('hud-rpm-fill');
    this.elShiftLights = document.getElementById('hud-shift-lights');
    this.shiftLeds = this.elShiftLights ? Array.from(this.elShiftLights.querySelectorAll('.led')) : [];
    this.elThrottleFill = document.getElementById('hud-throttle-fill');
    this.elBrakeFill = document.getElementById('hud-brake-fill');

    this.elNitroBox = document.getElementById('hud-nitro-box');
    this.elNitroFill = document.getElementById('hud-nitro-fill');
    this.elNitroVal = document.getElementById('hud-nitro-val');
    this.elDraftBox = document.getElementById('hud-draft-box');
    this.elDraftFill = document.getElementById('hud-draft-fill');
    this.elDraftVal = document.getElementById('hud-draft-val');
    this.elDamageFill = document.getElementById('hud-damage-fill');
    this.elDamagePct = document.getElementById('hud-damage-pct');
    this.elDamageIcon = document.getElementById('hud-damage-icon');

    this.elCamMode = document.getElementById('hud-cam-mode');
    this.elFpsWrap = document.getElementById('hud-fps-wrap');
    this.elFps = document.getElementById('hud-fps');
    this.elRttWrap = document.getElementById('hud-rtt-wrap');
    this.elRtt = document.getElementById('hud-rtt');
    this.elMuteBadge = document.getElementById('hud-mute-badge');

    this.elStartLights = document.getElementById('hud-start-lights');
    this.lightPods = this.elStartLights ? Array.from(this.elStartLights.querySelectorAll('.light-pod')) : [];

    this.elFlagBanner = document.getElementById('hud-flag-banner');
    this.elFlagTitle = document.getElementById('hud-flag-title');
    this.elFlagSub = document.getElementById('hud-flag-sub');
    this.elAlertPill = document.getElementById('hud-alert-pill');

    this.elLbRows = document.getElementById('hud-lb-rows');
    this.elStandingsOverlay = document.getElementById('hud-standings-overlay');
    this.elStandingsBody = document.getElementById('hud-standings-body');

    this.elTouchControls = document.getElementById('touch-controls');
    this.elLandscapeHint = document.getElementById('landscape-hint');
    this.btnDismissLandscape = document.getElementById('btn-dismiss-landscape');

    // Measure SVG speedometer arc length once
    this._arcLength = 290;
    if (this.elSpeedArc && typeof this.elSpeedArc.getTotalLength === 'function') {
      try {
        this._arcLength = this.elSpeedArc.getTotalLength();
        this.elSpeedArc.style.strokeDasharray = `${this._arcLength}`;
        this.elSpeedArc.style.strokeDashoffset = `${this._arcLength}`;
      } catch (_) {
        // Fallback 290
      }
    }

    // String cache for cheap DOM writes
    this._cache = new Map();
    this._domAccum = 0;
    this._flagTimer = 0;
    this._alertTimer = 0;
    this._standingsOpen = false;
    this._landscapeDismissed = false;
    this._isTouchMode = false;

    this.units = 'MPH';
    this.showFps = true;

    // Pre-build 7 pooled leaderboard rows (top 6 + optional local player row)
    this._lbPool = [];
    this._initLeaderboardPool();

    // Setup minimap
    this.minimapCanvas = document.getElementById('hud-minimap');
    this.minimapCtx = this.minimapCanvas ? this.minimapCanvas.getContext('2d') : null;
    this._minimapBg = null;
    this._mapScale = 1;
    this._mapOffsetX = 0;
    this._mapOffsetZ = 0;
    this._initMinimap();

    if (this.btnDismissLandscape) {
      this.btnDismissLandscape.addEventListener('click', () => {
        this._landscapeDismissed = true;
        if (this.elLandscapeHint) this.elLandscapeHint.classList.add('hidden');
      });
    }

    this._onResize = () => this._updateLandscapeHint();
    window.addEventListener('resize', this._onResize);
  }

  _setText(el, val) {
    if (!el) return;
    const str = String(val);
    if (this._cache.get(el) !== str) {
      this._cache.set(el, str);
      el.textContent = str;
    }
  }

  _initLeaderboardPool() {
    if (!this.elLbRows) return;
    this.elLbRows.textContent = '';
    for (let i = 0; i < 7; i++) {
      const row = document.createElement('div');
      row.className = 'lb-row hidden';

      const pos = document.createElement('span');
      pos.className = 'lb-pos';
      const color = document.createElement('span');
      color.className = 'lb-color';
      const num = document.createElement('span');
      num.className = 'lb-num';
      const name = document.createElement('span');
      name.className = 'lb-name';
      const gap = document.createElement('span');
      gap.className = 'lb-gap';

      row.append(pos, color, num, name, gap);
      this.elLbRows.appendChild(row);
      this._lbPool.push({ row, pos, color, num, name, gap });
    }
  }

  _initMinimap() {
    if (!this.minimapCanvas || !this.minimapCtx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = 196;
    const cssH = 128;
    this.minimapCanvas.width = Math.round(cssW * dpr);
    this.minimapCanvas.height = Math.round(cssH * dpr);
    this._mapW = this.minimapCanvas.width;
    this._mapH = this.minimapCanvas.height;
    this._mapDpr = dpr;

    const pts = sampleCenterline(14);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }

    const pad = 16 * dpr;
    const spanX = Math.max(1, maxX - minX);
    const spanZ = Math.max(1, maxZ - minZ);
    this._mapScale = Math.min((this._mapW - pad * 2) / spanX, (this._mapH - pad * 2) / spanZ);
    this._mapCenterX = (minX + maxX) * 0.5;
    this._mapCenterZ = (minZ + maxZ) * 0.5;

    // Pre-render static oval track onto an offscreen canvas
    const bg = document.createElement('canvas');
    bg.width = this._mapW;
    bg.height = this._mapH;
    const ctx = bg.getContext('2d');

    ctx.clearRect(0, 0, this._mapW, this._mapH);

    // Track outline (outer wall)
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const mx = this._worldToMapX(pts[i].x);
      const my = this._worldToMapY(pts[i].z);
      if (i === 0) ctx.moveTo(mx, my);
      else ctx.lineTo(mx, my);
    }
    ctx.closePath();

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.lineWidth = 11 * dpr;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.stroke();

    ctx.lineWidth = 8 * dpr;
    ctx.strokeStyle = '#1b2232';
    ctx.stroke();

    ctx.lineWidth = 1.2 * dpr;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Start / Finish line tick at s = 0
    const sf = centerAt(0, {});
    const sfx = this._worldToMapX(sf.x);
    const sfy = this._worldToMapY(sf.z);
    ctx.save();
    ctx.translate(sfx, sfy);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(-1.5 * dpr, -6 * dpr, 3 * dpr, 12 * dpr);
    ctx.fillStyle = '#e81d38';
    ctx.fillRect(-1.5 * dpr, -6 * dpr, 3 * dpr, 4 * dpr);
    ctx.restore();

    // Subtle infield label
    ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.font = `700 ${9 * dpr}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('2.0 MI OVAL', this._mapW * 0.5, this._mapH * 0.5);

    this._minimapBg = bg;
  }

  _worldToMapX(wx) {
    return this._mapW * 0.5 + (wx - this._mapCenterX) * this._mapScale;
  }

  _worldToMapY(wz) {
    return this._mapH * 0.5 + (wz - this._mapCenterZ) * this._mapScale;
  }

  setVisible(visible) {
    if (!this.root) return;
    this.root.classList.toggle('hidden', !visible);
    if (!visible) {
      this.setStandingsVisible(false);
      this.setStartLights('hidden', 0);
      this.hideFlag();
      this.hideAlert();
    } else {
      this._updateLandscapeHint();
    }
  }

  setTouchEnabled(enabled) {
    this._isTouchMode = Boolean(enabled);
    if (this.elTouchControls) {
      this.elTouchControls.classList.toggle('hidden', !this._isTouchMode);
    }
    this._updateLandscapeHint();
  }

  _updateLandscapeHint() {
    if (!this.elLandscapeHint) return;
    const hudVisible = this.root && !this.root.classList.contains('hidden');
    const isPortrait = window.innerHeight > window.innerWidth * 1.1;
    const show = hudVisible && this._isTouchMode && isPortrait && !this._landscapeDismissed;
    this.elLandscapeHint.classList.toggle('hidden', !show);
  }

  setSettings({ units, showFps, muted, cameraLabel, showRtt }) {
    if (units) {
      this.units = units;
      this._setText(this.elUnit, units);
    }
    if (typeof showFps === 'boolean') {
      this.showFps = showFps;
      if (this.elFpsWrap) this.elFpsWrap.classList.toggle('hidden', !showFps);
    }
    if (typeof muted === 'boolean' && this.elMuteBadge) {
      this.elMuteBadge.classList.toggle('hidden', !muted);
    }
    if (cameraLabel) {
      this._setText(this.elCamMode, cameraLabel);
    }
    if (typeof showRtt === 'boolean' && this.elRttWrap) {
      this.elRttWrap.classList.toggle('hidden', !showRtt);
    }
  }

  setStartLights(mode, litCount = 0) {
    if (!this.elStartLights) return;
    if (mode === 'hidden') {
      this.elStartLights.classList.add('hidden');
      return;
    }
    this.elStartLights.classList.remove('hidden');
    for (let i = 0; i < this.lightPods.length; i++) {
      const pod = this.lightPods[i];
      pod.classList.remove('red', 'green');
      if (mode === 'green') {
        pod.classList.add('green');
      } else if (mode === 'red' && i < litCount) {
        pod.classList.add('red');
      }
    }
  }

  showFlag(flagType, title, subtitle, duration = 3.2) {
    if (!this.elFlagBanner) return;
    this.elFlagBanner.classList.remove('hidden', 'flag-green', 'flag-white', 'flag-yellow', 'flag-checkered');
    this.elFlagBanner.classList.add(`flag-${flagType}`);
    this._setText(this.elFlagTitle, title);
    this._setText(this.elFlagSub, subtitle || '');
    this._flagTimer = duration;
  }

  hideFlag() {
    this._flagTimer = 0;
    if (this.elFlagBanner) this.elFlagBanner.classList.add('hidden');
  }

  showAlert(text, isInfo = false, duration = 2.0) {
    if (!this.elAlertPill) return;
    this.elAlertPill.classList.remove('hidden', 'info');
    if (isInfo) this.elAlertPill.classList.add('info');
    this._setText(this.elAlertPill, text);
    this._alertTimer = duration;
  }

  hideAlert() {
    this._alertTimer = 0;
    if (this.elAlertPill) this.elAlertPill.classList.add('hidden');
  }

  setStandingsVisible(visible, standings = null, localId = null, totalLaps = 5) {
    if (!this.elStandingsOverlay) return;
    const next = Boolean(visible);
    if (next !== this._standingsOpen) {
      this._standingsOpen = next;
      this.elStandingsOverlay.classList.toggle('hidden', !next);
    }
    if (next && standings && this.elStandingsBody) {
      this._renderFullStandings(standings, localId, totalLaps);
    }
  }

  _renderFullStandings(standings, localId, totalLaps) {
    const frag = document.createDocumentFragment();
    const leader = standings[0];
    for (let i = 0; i < standings.length; i++) {
      const c = standings[i];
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

      const tdLap = document.createElement('td');
      const dispLap = Math.min(totalLaps, Math.max(1, c.completedLaps + (c.finished ? 0 : 1)));
      tdLap.textContent = c.finished ? 'FIN' : `${dispLap}/${totalLaps}`;

      const tdBest = document.createElement('td');
      tdBest.textContent = formatLapTime(c.bestLapTime);

      const tdGap = document.createElement('td');
      if (i === 0) {
        tdGap.textContent = 'LEADER';
      } else if (c.finished && leader && leader.finished) {
        tdGap.textContent = formatGap(c.finishTime - leader.finishTime, '+');
      } else {
        tdGap.textContent = formatGap(c.gapToLeader, '+');
      }

      tr.append(tdPos, tdNum, tdName, tdLap, tdBest, tdGap);
      frag.appendChild(tr);
    }
    this.elStandingsBody.textContent = '';
    this.elStandingsBody.appendChild(frag);
  }

  /**
   * Main per-frame HUD update.
   * Minimap draws every frame; DOM text & bars throttle to ~15 Hz.
   */
  update(dt, data) {
    // Banner & alert timers
    if (this._flagTimer > 0) {
      this._flagTimer -= dt;
      if (this._flagTimer <= 0) this.hideFlag();
    }
    if (this._alertTimer > 0) {
      this._alertTimer -= dt;
      if (this._alertTimer <= 0) this.hideAlert();
    }

    // 1. Minimap canvas (every frame for smooth dots)
    if (data.cars && this.minimapCtx && this._minimapBg) {
      this._drawMinimap(data.cars, data.localCar ? data.localCar.id : null);
    }

    // 2. Throttled DOM telemetry (~15 Hz)
    this._domAccum += dt;
    if (this._domAccum < 0.066) return;
    this._domAccum = 0;

    const car = data.localCar;
    const standings = data.standings || [];

    if (car) {
      const speedMs = Math.max(0, Math.abs(car.visual ? car.visual.speed : 0));
      const isKmh = this.units === 'KMH';
      const displaySpeed = Math.round(speedMs * (isKmh ? KMH_PER_MS : MPH_PER_MS));
      const maxSpeedScale = isKmh ? 360 : 225;

      this._setText(this.elSpeed, displaySpeed);
      this._setText(this.elUnit, this.units);
      this._setText(this.elGear, car.gear || 1);

      // Speed SVG Arc
      if (this.elSpeedArc) {
        const speedFrac = clamp(displaySpeed / maxSpeedScale, 0, 1);
        const offset = this._arcLength * (1 - speedFrac);
        this.elSpeedArc.style.strokeDashoffset = offset.toFixed(1);
      }

      // RPM bar + 10 shift light LEDs
      const rawRpm = car.rpm || 0;
      const rpmFrac = rawRpm <= 1.5
        ? clamp(rawRpm, 0, 1)
        : clamp((rawRpm - 1400) / (8800 - 1400), 0, 1);

      if (this.elRpmFill) {
        this.elRpmFill.style.width = `${(rpmFrac * 100).toFixed(1)}%`;
      }
      if (this.elShiftLights) {
        const isRedline = rpmFrac >= 0.93;
        this.elShiftLights.classList.toggle('redline', isRedline);
        const litLeds = Math.round(rpmFrac * this.shiftLeds.length);
        for (let i = 0; i < this.shiftLeds.length; i++) {
          this.shiftLeds[i].classList.toggle('on', i < litLeds);
        }
      }

      // Throttle & Brake bars
      const thr = clamp(car.visual ? car.visual.throttle : 0, 0, 1);
      const brk = clamp(car.visual ? car.visual.brake : 0, 0, 1);
      if (this.elThrottleFill) this.elThrottleFill.style.width = `${(thr * 100).toFixed(0)}%`;
      if (this.elBrakeFill) this.elBrakeFill.style.width = `${(brk * 100).toFixed(0)}%`;

      // Position & Lap
      const totalLaps = data.totalLaps || 5;
      const displayLap = Math.min(totalLaps, Math.max(1, car.completedLaps + (car.finished ? 0 : 1)));
      this._setText(this.elPos, car.position || 1);
      this._setText(this.elTotalCars, standings.length || 1);
      this._setText(this.elLap, displayLap);
      this._setText(this.elTotalLaps, totalLaps);

      // Lap Times
      const curLapTime = data.phase === 'racing' && !car.finished
        ? Math.max(0, data.raceElapsed - car.lapStartTime)
        : (car.finished ? car.lastLapTime : 0);
      this._setText(this.elLapCur, formatLapTime(curLapTime));
      this._setText(this.elLapLast, formatLapTime(car.lastLapTime));
      this._setText(this.elLapBest, formatLapTime(car.bestLapTime));

      // Gap Ahead / Behind
      this._setText(this.elGapAhead, car.position <= 1 ? 'LEADER' : formatGap(car.gapAhead, '+'));
      this._setText(this.elGapBehind, car.position >= standings.length ? '--' : formatGap(car.gapBehind, '-'));

      // Nitro Boost Meter (Asphalt Drift-to-Charge)
      const nitro = clamp(car.nitro !== undefined ? car.nitro : 50, 0, 100);
      const nitroPct = Math.round(nitro);
      const nitroLabel = car.isNitroActive ? 'BOOST!' : (car.isDrifting ? `DRIFT +${nitroPct}%` : `${nitroPct}%`);
      this._setText(this.elNitroVal, nitroLabel);
      if (this.elNitroFill) this.elNitroFill.style.width = `${nitroPct}%`;
      if (this.elNitroBox) {
        this.elNitroBox.classList.toggle('nitro-active', Boolean(car.isNitroActive));
        this.elNitroBox.classList.toggle('drift-charging', Boolean(car.isDrifting) && !car.isNitroActive);
      }

      // Draft Meter
      const draft = clamp(car.draft || 0, 0, 1);
      const draftPct = Math.round(draft * 100);
      this._setText(this.elDraftVal, `${draftPct}%`);
      if (this.elDraftFill) this.elDraftFill.style.width = `${draftPct}%`;
      if (this.elDraftBox) this.elDraftBox.classList.toggle('draft-active', draft > 0.22);

      // Damage Indicator
      const dmg = clamp(car.visual ? car.visual.damage : 0, 0, 1);
      const dmgPct = Math.round(dmg * 100);
      this._setText(this.elDamagePct, `${dmgPct}%`);
      if (this.elDamageFill) {
        this.elDamageFill.style.width = `${dmgPct}%`;
        const dmgColor = dmg < 0.35 ? '#00e676' : dmg < 0.7 ? '#ffb800' : '#e81d38';
        this.elDamageFill.style.background = dmgColor;
        if (this.elDamageIcon) this.elDamageIcon.style.background = dmgColor;
      }
    }

    // FPS & RTT
    if (this.showFps && typeof data.fps === 'number') {
      this._setText(this.elFps, Math.round(data.fps));
    }
    if (data.isMultiplayer && typeof data.rtt === 'number') {
      this._setText(this.elRtt, Math.round(data.rtt));
    }

    // Mini-leaderboard (top 6 + always local player)
    this._updateMiniLeaderboard(standings, car ? car.id : null);

    // Full standings if Tab held
    if (this._standingsOpen) {
      this._renderFullStandings(standings, car ? car.id : null, data.totalLaps || 5);
    }
  }

  _updateMiniLeaderboard(standings, localId) {
    if (!this._lbPool.length) return;
    const count = standings.length;
    const topCount = Math.min(6, count);
    let localIndex = -1;
    for (let i = 0; i < count; i++) {
      if (standings[i].id === localId) {
        localIndex = i;
        break;
      }
    }

    const showExtraLocal = localIndex >= 6;
    const totalRows = showExtraLocal ? 7 : topCount;

    for (let r = 0; r < this._lbPool.length; r++) {
      const slot = this._lbPool[r];
      if (r >= totalRows) {
        slot.row.classList.add('hidden');
        continue;
      }

      const idx = (r === 6 && showExtraLocal) ? localIndex : r;
      const c = standings[idx];
      slot.row.classList.remove('hidden');
      slot.row.classList.toggle('is-you', c.id === localId);
      slot.row.classList.toggle('is-sep', r === 6 && showExtraLocal);

      this._setText(slot.pos, idx + 1);
      slot.color.style.background = c.color || '#e81d38';
      this._setText(slot.num, `#${c.number}`);
      this._setText(slot.name, c.name);
      this._setText(slot.gap, idx === 0 ? 'LDR' : formatGap(c.gapToLeader, '+'));
    }
  }

  _drawMinimap(cars, localId) {
    const ctx = this.minimapCtx;
    const dpr = this._mapDpr;
    ctx.clearRect(0, 0, this._mapW, this._mapH);
    ctx.drawImage(this._minimapBg, 0, 0);

    let localCar = null;
    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      if (c.id === localId) {
        localCar = c;
        continue;
      }
      const mx = this._worldToMapX(c.renderPos.x);
      const my = this._worldToMapY(c.renderPos.z);
      ctx.beginPath();
      ctx.arc(mx, my, (c.isAI ? 3.2 : 4.0) * dpr, 0, Math.PI * 2);
      ctx.fillStyle = c.color || '#cccccc';
      ctx.fill();
      ctx.lineWidth = (c.isAI ? 1.0 : 1.6) * dpr;
      ctx.strokeStyle = c.isAI ? '#070a11' : '#ffffff';
      ctx.stroke();
    }

    // Draw local car last on top with bright ring & heading arrow
    if (localCar) {
      const mx = this._worldToMapX(localCar.renderPos.x);
      const my = this._worldToMapY(localCar.renderPos.z);
      ctx.beginPath();
      ctx.arc(mx, my, 6.2 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 184, 0, 0.35)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(mx, my, 4.3 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = '#ffb800';
      ctx.fill();
      ctx.lineWidth = 1.6 * dpr;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
  }

  dispose() {
    window.removeEventListener('resize', this._onResize);
  }
}
