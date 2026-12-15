# Oval Thunder

**Oval Thunder** is a browser-based 3D stock-car oval racing game set on a high-banked 2-mile stadium superspeedway. Race solo against a full AI pack or create a private multiplayer room for up to 5 human drivers (filled out with AI to a 12-car field), with third-person chase, cockpit, hood, and broadcast TV cameras, drafting physics, packed cheering grandstands, and procedural audio — all running directly in the browser with zero build step.

## ▶ Play now

**[https://oval-thunder.onrender.com](https://oval-thunder.onrender.com)**

> Hosted on Render's free plan: if nobody has played for a while, the first load can take up to a minute while the server wakes up.

## Features

- **High-Banked Stadium Oval**: Analytic 2-mile superspeedway with 24° banked turns, 5° straights, SAFER-style outer barriers, catch fence, scoring pylon, infield, and animated grandstands.
- **Private Online Multiplayer**: 4-character room codes, optional room password, configurable race distance (3, 5, 10, or 20 laps) and AI field fill (up to 12 total cars), synchronized countdowns, live standings, and smooth snapshot interpolation.
- **120 Hz Vehicle Simulation**: Fixed-timestep stock-car physics with tyre slip, aerodynamic drafting, wall/car collisions, and progressive damage.
- **Zero Dependencies & Zero Build Step**: Plain ES modules with vendored Three.js r160 and a Python 3.9+ standard-library-only HTTP + WebSocket server.

## Run Locally

Requires **Python 3.9+** (no `pip install` needed).

```bash
python server.py
```

Open **http://localhost:8000** in your browser.

To use a custom port:

```bash
PORT=8080 python server.py
```

## Controls

### Keyboard
| Key | Action |
|---|---|
| `W` / `↑` | Throttle |
| `S` / `↓` | Brake |
| `A` / `←` | Steer Left |
| `D` / `→` | Steer Right |
| `Space` | Handbrake |
| `R` | Reset Car to Track |
| `C` | Cycle Camera (Chase / Cockpit / Hood / TV) |
| `M` | Mute / Unmute Audio |
| `Esc` | Pause / Menu |

### Gamepad & Mobile
- **Gamepad API**: Standard controllers are detected automatically with analog steering, throttle, and braking.
- **Touch Controls**: On-screen steering and pedal controls appear automatically on touch devices.

## Deploy Free on Render (Blueprint)

This repository includes a `render.yaml` Blueprint preconfigured for Render's free tier:

1. Push this repository to GitHub (or GitLab / Bitbucket).
2. Sign in to [Render](https://render.com) and click **New → Blueprint**.
3. Connect your repository — Render detects `render.yaml` automatically (`runtime: python`, `plan: free`, `startCommand: python server.py`, `healthCheckPath: /healthz`, `autoDeploy: true`).
4. Click **Apply** to deploy. Render assigns a public `https://` URL and handles WebSocket (`wss://`) upgrades on `/ws` automatically.

## Tech Stack

- **Rendering**: Three.js r160 (vendored ES module), procedural Canvas/Data textures, adaptive pixel ratio.
- **Frontend**: Vanilla JavaScript ES modules (`src/*.js`), HTML5/CSS3 HUD & minimap, WebAudio procedural engine/tyre/crowd/impact synthesizer.
- **Backend**: Single-file Python 3.9+ `asyncio` server (`server.py`) implementing static file serving (explicit allowlist, in-memory gzip cache, ETag/304, strict CSP headers) and RFC 6455 WebSockets on `/ws` over a single port.
