/**
 * input.js — Unified Keyboard, Gamepad API, and Mobile Touch input manager.
 *
 * Conventions (SPEC.md):
 *   steer: -1..+1 where +1 = driver's LEFT, -1 = driver's RIGHT.
 *   throttle: 0..1
 *   brake: 0..1
 *   handbrake: boolean
 *
 * Keyboard/touch steering uses speed-sensitive ramp rates so digital keys feel
 * progressive and controllable at 200+ MPH on banked turns.
 */

const DEADZONE = 0.1;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function applyAnalogCurve(raw, deadzone = DEADZONE) {
  const abs = Math.abs(raw);
  if (abs <= deadzone) return 0;
  const norm = (abs - deadzone) / (1 - deadzone);
  // Progressive curve: finer precision near center for high-speed oval lines
  const curved = 0.42 * norm + 0.58 * norm * norm;
  return raw < 0 ? -curved : curved;
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export class InputManager {
  constructor() {
    this.gameplayEnabled = false;
    this.isTouchDevice =
      ('ontouchstart' in window) ||
      (navigator.maxTouchPoints > 0) ||
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

    // Digital key states
    this._keys = {
      up: false,
      down: false,
      left: false,
      right: false,
      handbrake: false,
      nitro: false,
      standings: false,
    };

    // Touch button states
    this._touch = {
      up: false,
      down: false,
      left: false,
      right: false,
      nitro: false,
    };

    // Pending one-shot actions (consumed once per sample() call)
    this._pending = {
      reset: false,
      camera: false,
      mute: false,
      pause: false,
    };

    // Smoothed digital values
    this._smoothSteer = 0;
    this._smoothThrottle = 0;
    this._smoothBrake = 0;

    // Gamepad edge-trigger memory
    this._prevPad = {
      camera: false,
      reset: false,
      pause: false,
      mute: false,
    };

    // Reusable output object (zero per-frame allocations)
    this.state = {
      throttle: 0,
      brake: 0,
      steer: 0,
      handbrake: false,
      nitro: false,
      standings: false,
      actions: {
        reset: false,
        camera: false,
        mute: false,
        pause: false,
      },
    };

    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onBlur = this._onBlur.bind(this);

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);

    this._touchCleanup = [];
    this._bindTouchControls();
  }

  setGameplayEnabled(enabled) {
    this.gameplayEnabled = Boolean(enabled);
    if (!this.gameplayEnabled) {
      this._clearHeld();
    }
  }

  _clearHeld() {
    this._keys.up = false;
    this._keys.down = false;
    this._keys.left = false;
    this._keys.right = false;
    this._keys.handbrake = false;
    this._keys.nitro = false;
    this._keys.standings = false;
    this._touch.up = false;
    this._touch.down = false;
    this._touch.left = false;
    this._touch.right = false;
    this._touch.nitro = false;
    this._smoothSteer = 0;
    this._smoothThrottle = 0;
    this._smoothBrake = 0;
  }

  _onBlur() {
    this._clearHeld();
  }

  _onKeyDown(e) {
    if (isEditableElement(document.activeElement)) {
      return;
    }

    const code = e.code;

    // One-shot global shortcuts (handled even when paused for Escape/M)
    if (code === 'Escape') {
      if (!e.repeat) this._pending.pause = true;
      return;
    }
    if (code === 'KeyM') {
      if (!e.repeat) this._pending.mute = true;
      return;
    }

    if (!this.gameplayEnabled) return;

    switch (code) {
      case 'KeyW':
      case 'ArrowUp':
        this._keys.up = true;
        e.preventDefault();
        break;
      case 'KeyS':
      case 'ArrowDown':
        this._keys.down = true;
        e.preventDefault();
        break;
      case 'KeyA':
      case 'ArrowLeft':
        this._keys.left = true;
        e.preventDefault();
        break;
      case 'KeyD':
      case 'ArrowRight':
        this._keys.right = true;
        e.preventDefault();
        break;
      case 'Space':
        this._keys.handbrake = true;
        e.preventDefault();
        break;
      case 'ShiftLeft':
      case 'ShiftRight':
        this._keys.nitro = true;
        e.preventDefault();
        break;
      case 'Tab':
        this._keys.standings = true;
        e.preventDefault();
        break;
      case 'KeyR':
        if (!e.repeat) this._pending.reset = true;
        break;
      case 'KeyC':
        if (!e.repeat) this._pending.camera = true;
        break;
      default:
        break;
    }
  }

  _onKeyUp(e) {
    switch (e.code) {
      case 'KeyW':
      case 'ArrowUp':
        this._keys.up = false;
        break;
      case 'KeyS':
      case 'ArrowDown':
        this._keys.down = false;
        break;
      case 'KeyA':
      case 'ArrowLeft':
        this._keys.left = false;
        break;
      case 'KeyD':
      case 'ArrowRight':
        this._keys.right = false;
        break;
      case 'Space':
        this._keys.handbrake = false;
        break;
      case 'ShiftLeft':
      case 'ShiftRight':
        this._keys.nitro = false;
        break;
      case 'Tab':
        this._keys.standings = false;
        break;
      default:
        break;
    }
  }

  _bindTouchControls() {
    const bindHold = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      const activePointers = new Set();

      const down = (e) => {
        e.preventDefault();
        this.isTouchDevice = true;
        activePointers.add(e.pointerId);
        if (el.setPointerCapture) {
          try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
        }
        this._touch[key] = true;
        el.classList.add('pressed');
      };

      const up = (e) => {
        activePointers.delete(e.pointerId);
        if (activePointers.size === 0) {
          this._touch[key] = false;
          el.classList.remove('pressed');
        }
      };

      el.addEventListener('pointerdown', down, { passive: false });
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
      el.addEventListener('lostpointercapture', up);

      this._touchCleanup.push(() => {
        el.removeEventListener('pointerdown', down);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
        el.removeEventListener('lostpointercapture', up);
      });
    };

    const bindTap = (id, actionKey) => {
      const el = document.getElementById(id);
      if (!el) return;
      const down = (e) => {
        e.preventDefault();
        this._pending[actionKey] = true;
      };
      el.addEventListener('pointerdown', down, { passive: false });
      this._touchCleanup.push(() => el.removeEventListener('pointerdown', down));
    };

    bindHold('btn-touch-left', 'left');
    bindHold('btn-touch-right', 'right');
    bindHold('btn-touch-throttle', 'up');
    bindHold('btn-touch-brake', 'down');
    bindHold('btn-touch-nitro', 'nitro');

    bindTap('btn-touch-cam', 'camera');
    bindTap('btn-touch-reset', 'reset');
    bindTap('btn-touch-pause', 'pause');
  }

  _pollGamepad() {
    if (!navigator.getGamepads) return null;
    const pads = navigator.getGamepads();
    if (!pads) return null;
    for (let i = 0; i < pads.length; i++) {
      const gp = pads[i];
      if (gp && gp.connected) return gp;
    }
    return null;
  }

  /**
   * Sample all input devices and return the reused control state object.
   * @param {number} dt - Frame delta time in seconds.
   * @param {number} speedMs - Current car forward speed in m/s (for steering smoothing).
   * @returns {{ throttle:number, brake:number, steer:number, handbrake:boolean, standings:boolean, actions:{ reset:boolean, camera:boolean, mute:boolean, pause:boolean } }}
   */
  sample(dt, speedMs = 0) {
    const safeDt = clamp(dt || 0.016, 0.001, 0.05);
    const absSpeed = Math.abs(speedMs);

    // 1. Digital (Keyboard + Touch) raw intent
    const digThrottle = (this._keys.up || this._touch.up) ? 1 : 0;
    const digBrake = (this._keys.down || this._touch.down) ? 1 : 0;
    const digLeft = (this._keys.left || this._touch.left) ? 1 : 0;
    const digRight = (this._keys.right || this._touch.right) ? 1 : 0;
    const digSteerTarget = digLeft - digRight; // +1 left, -1 right

    // Speed-sensitive digital steering ramp:
    // At low speed: crisp turn-in; at 200 MPH (~90 m/s): smooth progressive turn-in
    // Counter-steering ramps faster so catching a slide feels intuitive.
    const speedFrac = clamp(absSpeed / 90, 0, 1);
    const rampIn = 5.2 - 2.9 * speedFrac;        // 5.2/s -> 2.3/s
    const returnRate = 8.0 - 2.2 * speedFrac;    // 8.0/s -> 5.8/s

    if (digSteerTarget === 0) {
      const step = returnRate * safeDt;
      if (Math.abs(this._smoothSteer) <= step) {
        this._smoothSteer = 0;
      } else {
        this._smoothSteer -= Math.sign(this._smoothSteer) * step;
      }
    } else {
      const isCounterSteer =
        this._smoothSteer !== 0 && Math.sign(digSteerTarget) !== Math.sign(this._smoothSteer);
      const rate = isCounterSteer ? rampIn * 1.85 : rampIn;
      const diff = digSteerTarget - this._smoothSteer;
      const step = rate * safeDt;
      if (Math.abs(diff) <= step) {
        this._smoothSteer = digSteerTarget;
      } else {
        this._smoothSteer += Math.sign(diff) * step;
      }
    }

    // Gentle digital pedal smoothing so taps don't feel binary
    const thrRate = digThrottle > this._smoothThrottle ? 7.5 : 10.0;
    this._smoothThrottle += clamp(digThrottle - this._smoothThrottle, -thrRate * safeDt, thrRate * safeDt);
    const brkRate = digBrake > this._smoothBrake ? 9.5 : 12.0;
    this._smoothBrake += clamp(digBrake - this._smoothBrake, -brkRate * safeDt, brkRate * safeDt);

    let throttle = this._smoothThrottle;
    let brake = this._smoothBrake;
    let steer = this._smoothSteer;
    let handbrake = this._keys.handbrake;
    let nitro = this._keys.nitro || this._touch.nitro;
    let standings = this._keys.standings;

    // 2. Gamepad API polling (overrides analog axes when active)
    const gp = this._pollGamepad();
    if (gp) {
      const btns = gp.buttons;
      const axes = gp.axes;

      // Standard gamepad buttons: 7=RT, 6=LT, 0=A, 1=B, 2=X, 3=Y, 4=LB, 5=RB, 8=Select, 9=Start
      const rt = btns[7] ? btns[7].value : 0;
      const lt = btns[6] ? btns[6].value : 0;
      const btnA = btns[0] && btns[0].pressed ? 1 : 0;
      const btnX = btns[2] && btns[2].pressed ? 1 : 0;
      const btnB = btns[1] && btns[1].pressed;
      const btnY = btns[3] && btns[3].pressed;
      const btnLB = btns[4] && btns[4].pressed;
      const btnRB = btns[5] && btns[5].pressed;
      const btnBack = btns[8] && btns[8].pressed;
      const btnStart = btns[9] && btns[9].pressed;

      // Edge-triggered one-shots
      if (btnStart && !this._prevPad.pause) this._pending.pause = true;
      if (this.gameplayEnabled) {
        if (btnY && !this._prevPad.camera) this._pending.camera = true;
        if (btnBack && !this._prevPad.reset) this._pending.reset = true;
      }
      this._prevPad.pause = Boolean(btnStart);
      this._prevPad.camera = Boolean(btnY);
      this._prevPad.reset = Boolean(btnBack);

      if (this.gameplayEnabled) {
        // Left stick X: negative is left, positive is right -> negate for +left convention
        const rawAxis = axes && axes.length > 0 ? axes[0] : 0;
        const padSteer = -applyAnalogCurve(rawAxis);
        if (Math.abs(padSteer) > 0.001) {
          steer = padSteer;
          this._smoothSteer = padSteer;
        }

        const padThrottle = Math.max(rt, btnA);
        const padBrake = Math.max(lt, btnX);
        if (padThrottle > 0.02) throttle = Math.max(throttle, padThrottle);
        if (padBrake > 0.02) brake = Math.max(brake, padBrake);
        if (btnB || btnLB) handbrake = true;
        if (btnRB) nitro = true;
      }
    } else {
      this._prevPad.pause = false;
      this._prevPad.camera = false;
      this._prevPad.reset = false;
    }

    // 3. Populate reused state object & consume one-shots
    const s = this.state;
    if (this.gameplayEnabled) {
      s.throttle = clamp(throttle, 0, 1);
      s.brake = clamp(brake, 0, 1);
      s.steer = clamp(steer, -1, 1);
      s.handbrake = Boolean(handbrake);
      s.nitro = Boolean(nitro);
      s.standings = Boolean(standings);
    } else {
      s.throttle = 0;
      s.brake = 0;
      s.steer = 0;
      s.handbrake = false;
      s.nitro = false;
      s.standings = false;
    }

    s.actions.reset = this._pending.reset;
    s.actions.camera = this._pending.camera;
    s.actions.mute = this._pending.mute;
    s.actions.pause = this._pending.pause;

    this._pending.reset = false;
    this._pending.camera = false;
    this._pending.mute = false;
    this._pending.pause = false;

    return s;
  }

  dispose() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    for (let i = 0; i < this._touchCleanup.length; i++) {
      this._touchCleanup[i]();
    }
    this._touchCleanup.length = 0;
  }
}

export function createInput() {
  const manager = new InputManager();
  return {
    manager,
    sample: (dt, speedMs) => manager.sample(dt, speedMs),
    setGameplayEnabled: (v) => manager.setGameplayEnabled(v),
    get isTouchDevice() { return manager.isTouchDevice; },
    dispose: () => manager.dispose(),
  };
}
