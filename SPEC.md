# Oval Thunder — Build Spec & Module Contracts

Realistic browser stock-car oval racer. 1–5 human players per private room (plus AI to fill the field),
third-person chase cam by default, cockpit and TV cams, packed grandstands with a cheering crowd,
locked 60/120 FPS on mid laptops. Zero build step: plain ES modules + vendored Three.js r160.

**Branding rule:** everything is original. No real series names, team names, manufacturer badges,
sponsor logos or real driver names anywhere (in code, textures or UI). Invent fictional sponsors
("Voltline Energy", "Redline Tires", "Apex Brake Co." etc.) and use only generic "stock car" styling.

## Folder layout (each file has ONE owner)

| File | Owner | Purpose |
|---|---|---|
| `src/vendor/three.module.js` | lead (done) | Three.js r160, import as `./vendor/three.module.js` |
| `src/track.js` | lead (done) | Analytic track model — **read it first, do not modify** |
| `src/world.js` | Visual Design | Track mesh, walls, fence, grandstands, crowd, lighting, sky, infield, pylon |
| `src/carModel.js` | Visual Design | Stock-car mesh factory + per-frame visual update |
| `src/physics.js` | Vehicle Dynamics | Car simulation, collisions, drafting |
| `src/ai.js` | Vehicle Dynamics | AI drivers |
| `src/audio.js` | Vehicle Dynamics | WebAudio engine/tire/crowd/impact sound |
| `server.py` | Netcode | Zero-dependency Python HTTP + WebSocket server, rooms, race control |
| `src/net.js` | Netcode | Browser WebSocket client |
| `render.yaml`, `README.md` | Netcode | Render free-tier blueprint + docs |
| `index.html`, `style.css` | Gameplay | Menus, lobby, HUD, results DOM |
| `src/main.js` | Gameplay | Boot, game loop, race flow, remote-car interpolation |
| `src/camera.js`, `src/input.js`, `src/hud.js` | Gameplay | Cameras, keyboard/gamepad/touch, HUD + minimap |

Do not edit files you don't own. If you need something from another module, code against the
contract below exactly; note any gap in your final report instead of editing other files.

## Global conventions

- Units: metres, seconds, kilograms, radians. Speeds in m/s internally (HUD converts to MPH/KMH).
- World: +Y up. Track math lives in `track.js` (see header comment there): `s` = arc length (0 = start/finish,
  increases in travel direction), `d` = lateral offset (+ toward outside wall). Cars turn LEFT.
- **Car orientation:** car local axes are **+Z forward, +Y up, +X = driver's LEFT** (so local −X is right).
  Heading `yaw` is rotation about world +Y; forward vector = `(sin yaw, 0, cos yaw)`. On the frontstretch yaw = π/2.
- Car dimensions (approx real stock car): length 5.1 m, width 1.95 m, height 1.30 m, wheelbase 2.79 m,
  track width 1.6 m, wheel radius 0.34 m. Car origin = ground contact center (y = 0 at the tyre contact patch, between axles).
- Physics runs at a fixed **120 Hz** (`dt = 1/120`) driven by `main.js`; rendering interpolates.
- Field: humans (≤5) + AI fill, total field size ≤ **12** cars.
- Imports: `import * as THREE from './vendor/three.module.js';` and `import { ... } from './track.js';`
- No external network requests at runtime besides the game's own WebSocket (CSP is `'self'` only).
  Generate every texture procedurally (CanvasTexture / DataTexture) — no image downloads.

## Quality presets (passed to World / carModel; owned by main.js)

```js
// quality object
{ name: 'low'|'medium'|'high', shadows: bool, shadowMapSize: 1024|2048,
  crowdDensity: 0..1, pixelRatioCap: number, antialias: bool, drawDistance: metres }
```

## Contracts

### world.js (Visual Design)
```js
export class World {
  constructor(scene, renderer, quality)   // build everything once; add to scene
  update(dt, time, info)                  // info = { cameraPos: THREE.Vector3, focusPos: THREE.Vector3,
                                          //   excitement: 0..1 (crowd energy), flag: 'none'|'green'|'yellow'|'white'|'checkered' }
  setStandings(rows)                      // rows = [{ pos, number, name }] — scoring pylon (may be throttled internally)
  setQuality(quality)
  dispose()
}
```
Must keep the shadow camera following `info.focusPos`. Target ≤ ~180 draw calls total for world.

### carModel.js (Visual Design)
```js
export function createCarMesh({ color, accent, number, sponsor, driverName })  // -> THREE.Group
// group.userData.cockpitAnchor : THREE.Object3D at the driver's eye (for first-person cam)
// group.userData.hoodAnchor    : THREE.Object3D on the hood (for hood cam)
export function updateCarMesh(group, visual, dt)
// visual = { speed (m/s), steer (-1..1, + = left), brake (0..1), throttle (0..1),
//            wheelSpin (rad, accumulated), damage (0..1), sparks (0..1) }
export const CAR_LIVERIES  // array of 12 original { color, accent, number, sponsor } presets
```
Position/rotation of the group are set by main.js from physics (`pos`, `quat`); updateCarMesh only animates
wheels, steering, brake lights, damage deformation/smoke, exhaust/sparks.

### physics.js (Vehicle Dynamics)
```js
export class CarPhysics {
  constructor({ id, s, d, yaw, params? })   // spawn at a grid slot (use gridSlot() from track.js)
  step(dt, input, others)                   // input = { throttle 0..1, brake 0..1, steer -1..1 (+left), handbrake bool }
                                            // others = array of other car "proxies" { id, pos:{x,y,z}, vel:{x,z}, yaw }
  // Public read-only state (update every step):
  pos {x,y,z}  quat {x,y,z,w}  vel {x,y,z}  yaw  speed (m/s, signed forward)
  s  d  lap (int, starts 0, +1 each time s wraps forward past 0)  lapProgress (lap + s/L)
  rpm  gear (1..4)  throttle  brake  steer (applied, smoothed)  wheelSpin (rad)
  slip (0..1 tyre slide amount)  draft (0..1)  damage (0..1)  onTrack (bool)  wallHit (impact speed this step, m/s)
  setTransform({ x, z, yaw, speed })       // teleport/reset (used for reset-to-track key)
  freeze(bool)                              // hold on grid during countdown
}
export function resolveCarCollisions(cars) // cars = array of CarPhysics (local sim), impulse-based, call once per step
export function applyRemoteContact(car, proxy) // push local car out of a network-controlled car (one-sided)
```

### ai.js (Vehicle Dynamics)
```js
export class AIDriver {
  constructor(car, { skill: 0..1, aggression: 0..1, name })
  getInput(dt, allCars)   // allCars = array of { s, d, speed, id } ; returns input object for car.step
}
```

### audio.js (Vehicle Dynamics)
```js
export const GameAudio = {
  init(),                 // call from a user gesture
  setMuted(bool), setVolume(0..1),
  updateListener(pos, quat),
  updateCar(id, { pos, rpm, throttle, slip, speed, isLocal }),
  removeCar(id),
  crowd(excitement 0..1), // continuous ambience level
  cheer(),                // big roar (lead change, finish)
  impact(strength 0..1),
  countdownBeep(final bool),
};
```

### net.js + server.py (Netcode)
```js
export class Net {
  connect(url?)                         // default: same host, ws/wss auto
  on(type, cb)                          // events listed below
  createRoom({ name, color, number, password, laps, aiCount })
  joinRoom({ code, password, name, color, number })
  leaveRoom()
  setReady(bool)
  configure({ laps, aiCount })          // host only
  startRace()                           // host only
  sendState(packet)                     // throttled internally to 30 Hz
  sendLap({ lap, time })                // when local car completes a lap
  sendFinish({ time })
  get id ; get roomCode ; get isHost ; get connected ; get rtt
}
```
Server → client events: `welcome {id}`, `room {code, hostId, players:[{id,name,color,number,ready}], laps, aiCount, state}`,
`error {msg}`, `countdown {startAt}` (server epoch ms; clients convert with clock offset), `state {id, ...packet}`,
`standings {rows}`, `finish {results:[{id,name,time,pos}]}`, `left {id}`.
Packet (client → server → others): `{ p:[x,y,z], q:[x,y,z,w], v: speed, st: steer, b: brake, th: throttle,
r: rpm, g: gear, s, l: lap, dm: damage, t: clientTime, ai?: [ ...same shape with id ] }` — the host also
simulates the AI cars and includes their states in `ai`.
Rooms: 4-char code, optional password, max 5 humans, host config (laps 3/5/10/20, aiCount 0–11, total ≤12).
Server serves static files from an explicit allowlist, sends CSP `default-src 'self'; connect-src 'self' ws: wss:`,
rate-limits messages, reads `PORT` env var.

### Gameplay (main.js, camera.js, input.js, hud.js, index.html, style.css)
- Menus: Quick Race (solo vs AI), Create Room, Join Room (code + password), Settings (quality, units, camera, volume).
- Race flow: grid → countdown (lights) → green flag → laps → white flag (final lap) → checkered → results.
- Cameras: Chase (default), Cockpit (first person), Hood, TV/broadcast; `C` cycles. Speed-based FOV, spring-damped chase.
- Input: WASD/arrows, Space handbrake, R reset to track, C camera, M mute, Esc pause; Gamepad API (analog);
  touch controls on mobile.
- HUD: speed, gear + RPM bar, position x/N, lap x/N, current/last/best lap, gap to car ahead, draft meter,
  damage, minimap (uses `sampleCenterline`), flag banner messages, FPS counter.
- Loop: rAF, fixed 120 Hz physics accumulator, interpolation, adaptive pixel ratio to hold the target FPS.
