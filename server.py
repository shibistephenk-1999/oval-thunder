"""
Oval Thunder — Zero-Dependency HTTP + RFC 6455 WebSocket Server
Runs on Python 3.9+ standard library only (no pip install required).

Serves static game files over HTTP (with gzip caching, ETag/304, and strict
security headers) and handles real-time multiplayer rooms over WebSocket on /ws,
all on a single port (PORT env var, default 8000).
"""
import asyncio
import base64
import gzip
import hashlib
import hmac
import json
import logging
import math
import os
import random
import re
import string
import struct
import time
from collections import defaultdict
from pathlib import Path
from typing import Dict, List, Optional, Tuple

# ---------------------------------------------------------------------------
# Configuration & Constants
# ---------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent
WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))

MAX_CLIENTS = 200
MAX_CONNS_PER_IP = 10
MAX_ROOMS = 50
MAX_HUMANS_PER_ROOM = 5
MAX_FIELD_SIZE = 12
VALID_LAPS = (3, 5, 10, 20)

MAX_WS_PAYLOAD = 16 * 1024  # 16 KB message cap
MAX_HTTP_HEADER = 16 * 1024
WS_PING_INTERVAL = 25.0     # send WS ping if silent for 25 s
WS_IDLE_TIMEOUT = 65.0      # disconnect if silent for 65 s

STATE_RATE_HZ = 40.0        # drop state packets above 40 Hz
STATE_BURST_TOKENS = 6.0    # small burst allowance for network jitter
CONTROL_RATE_LIMIT = 40     # max non-state messages per second

COUNTDOWN_MS = 5000         # 5 s pre-race countdown
STANDINGS_HZ = 2.0          # standings broadcast rate while racing
FINISH_GRACE_SEC = 60.0     # conclude race 60 s after winner finishes
LOBBY_AUTO_RESET_SEC = 15.0 # return finished room to lobby after 15 s if host doesn't

# Track length from src/track.js: 4 * halfStraight(400) + 2 * pi * radius(250)
TRACK_LENGTH = 1600.0 + 500.0 * math.pi

CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no ambiguous 0/O/1/I
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
CTRL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")

CSP_VALUE = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "connect-src 'self' ws: wss:; "
    "media-src 'self' blob:"
)

SEC_HEADERS = (
    "X-Content-Type-Options: nosniff\r\n"
    "X-Frame-Options: DENY\r\n"
    "Referrer-Policy: no-referrer\r\n"
    f"Content-Security-Policy: {CSP_VALUE}\r\n"
)

ALLOWED_FILES: Dict[str, str] = {
    "/": "index.html",
    "/index.html": "index.html",
    "/style.css": "style.css",
    "/src/main.js": "src/main.js",
    "/src/camera.js": "src/camera.js",
    "/src/input.js": "src/input.js",
    "/src/hud.js": "src/hud.js",
    "/src/world.js": "src/world.js",
    "/src/carModel.js": "src/carModel.js",
    "/src/physics.js": "src/physics.js",
    "/src/ai.js": "src/ai.js",
    "/src/audio.js": "src/audio.js",
    "/src/commentary.js": "src/commentary.js",
    "/src/pickups.js": "src/pickups.js",
    "/src/net.js": "src/net.js",
    "/src/track.js": "src/track.js",
    "/src/vendor/three.module.js": "src/vendor/three.module.js",
}

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
}

COMPRESSIBLE_EXTS = {".html", ".css", ".js"}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("oval-thunder")

# ---------------------------------------------------------------------------
# In-memory Static File Cache (raw + gzip + ETag)
# ---------------------------------------------------------------------------

# rel_path -> (mtime_ns, size, raw_bytes, gz_bytes, etag_raw, etag_gz)
_STATIC_CACHE: Dict[str, Tuple[int, int, bytes, Optional[bytes], str, Optional[str]]] = {}


def get_cached_static(rel_path: str):
    file_path = ROOT / rel_path
    try:
        st = file_path.stat()
    except OSError:
        _STATIC_CACHE.pop(rel_path, None)
        return None
    if not file_path.is_file():
        return None

    cached = _STATIC_CACHE.get(rel_path)
    if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
        return cached

    raw = file_path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()[:16]
    etag_raw = f'"{digest}"'
    ext = file_path.suffix.lower()
    if ext in COMPRESSIBLE_EXTS:
        gz = gzip.compress(raw, compresslevel=6)
        etag_gz = f'"{digest}-gz"'
    else:
        gz = None
        etag_gz = None

    entry = (st.st_mtime_ns, st.st_size, raw, gz, etag_raw, etag_gz)
    _STATIC_CACHE[rel_path] = entry
    return entry


def etag_matches(if_none_match: str, etag: str) -> bool:
    if not if_none_match:
        return False
    target = etag.strip()
    if target.startswith("W/"):
        target = target[2:]
    for part in if_none_match.split(","):
        token = part.strip()
        if token == "*":
            return True
        if token.startswith("W/"):
            token = token[2:]
        if token == target:
            return True
    return False


# ---------------------------------------------------------------------------
# Validation Helpers
# ---------------------------------------------------------------------------

def now_ms() -> int:
    return int(time.time() * 1000)


def sanitize_name(raw, fallback: str) -> str:
    if not isinstance(raw, str):
        return fallback
    cleaned = CTRL_CHARS_RE.sub("", raw).strip()[:16]
    return cleaned if cleaned else fallback


def sanitize_color(raw, fallback: str = "#e63946") -> str:
    if isinstance(raw, str) and HEX_COLOR_RE.match(raw.strip()):
        return raw.strip()
    return fallback


def sanitize_number(raw, fallback: int = 1) -> int:
    try:
        n = int(raw)
        if 1 <= n <= 99:
            return n
    except (TypeError, ValueError):
        pass
    return fallback


def sanitize_password(raw) -> str:
    if not isinstance(raw, str):
        return ""
    return CTRL_CHARS_RE.sub("", raw).strip()[:32]


def _finite_float(val, lo: float, hi: float, default: Optional[float] = None) -> Optional[float]:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return default
    f = float(val)
    if not math.isfinite(f):
        return default
    if f < lo:
        return lo
    if f > hi:
        return hi
    return f


def _finite_int(val, lo: int, hi: int, default: int = 0) -> int:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return default
    f = float(val)
    if not math.isfinite(f):
        return default
    i = int(round(f))
    if i < lo:
        return lo
    if i > hi:
        return hi
    return i


def validate_car_packet(data: dict) -> Optional[dict]:
    """Validate and normalize a single car kinematics packet."""
    if not isinstance(data, dict):
        return None
    p = data.get("p")
    q = data.get("q")
    if not (isinstance(p, list) and len(p) == 3):
        return None
    if not (isinstance(q, list) and len(q) == 4):
        return None

    px = _finite_float(p[0], -5000.0, 5000.0)
    py = _finite_float(p[1], -500.0, 500.0)
    pz = _finite_float(p[2], -5000.0, 5000.0)
    if px is None or py is None or pz is None:
        return None

    qx = _finite_float(q[0], -1.1, 1.1)
    qy = _finite_float(q[1], -1.1, 1.1)
    qz = _finite_float(q[2], -1.1, 1.1)
    qw = _finite_float(q[3], -1.1, 1.1)
    if qx is None or qy is None or qz is None or qw is None:
        return None

    s_val = _finite_float(data.get("s", 0.0), -TRACK_LENGTH, TRACK_LENGTH * 2.0, 0.0)
    s_wrapped = s_val % TRACK_LENGTH

    out = {
        "p": [round(px, 2), round(py, 2), round(pz, 2)],
        "q": [round(qx, 3), round(qy, 3), round(qz, 3), round(qw, 3)],
        "v": round(_finite_float(data.get("v", 0.0), -200.0, 300.0, 0.0), 2),
        "st": round(_finite_float(data.get("st", 0.0), -1.5, 1.5, 0.0), 2),
        "b": round(_finite_float(data.get("b", 0.0), 0.0, 1.5, 0.0), 2),
        "th": round(_finite_float(data.get("th", 0.0), 0.0, 1.5, 0.0), 2),
        "r": _finite_int(data.get("r", 0), 0, 20000, 0),
        "g": _finite_int(data.get("g", 1), 0, 8, 1),
        "s": round(s_wrapped, 2),
        "l": _finite_int(data.get("l", 0), -1, 100, 0),
        "dm": round(_finite_float(data.get("dm", 0.0), 0.0, 1.5, 0.0), 2),
        "ni": 1 if data.get("ni") else 0,
        "dr": 1 if data.get("dr") else 0,
    }

    t_val = data.get("t")
    if not isinstance(t_val, bool) and isinstance(t_val, (int, float)) and math.isfinite(t_val):
        out["t"] = int(round(t_val))

    return out


# ---------------------------------------------------------------------------
# RFC 6455 WebSocket Framing
# ---------------------------------------------------------------------------

def encode_ws_frame(payload, opcode: int = 0x1) -> bytes:
    data = payload.encode("utf-8") if isinstance(payload, str) else payload
    length = len(data)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", length))
    return bytes(header) + data


def encode_close_frame(code: int = 1000, reason: str = "") -> bytes:
    payload = struct.pack("!H", code) + reason.encode("utf-8")[:123]
    return encode_ws_frame(payload, opcode=0x8)


class WSProtocolError(Exception):
    def __init__(self, code: int, msg: str):
        super().__init__(msg)
        self.code = code


async def read_ws_message(reader: asyncio.StreamReader) -> Tuple[int, bytes]:
    """Read one complete (possibly fragmented) RFC 6455 client frame/message."""
    fragments: List[bytes] = []
    msg_opcode: Optional[int] = None
    total_len = 0

    while True:
        hdr = await reader.readexactly(2)
        b1, b2 = hdr[0], hdr[1]
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F

        if not masked:
            raise WSProtocolError(1002, "Client frames must be masked")

        if length == 126:
            length = struct.unpack("!H", await reader.readexactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await reader.readexactly(8))[0]

        is_control = bool(opcode & 0x08)
        if is_control:
            if not fin or length > 125:
                raise WSProtocolError(1002, "Invalid control frame")
        else:
            if length > MAX_WS_PAYLOAD or (total_len + length) > MAX_WS_PAYLOAD:
                raise WSProtocolError(1009, "Message exceeds 16 KB limit")

        mask_key = await reader.readexactly(4)
        payload = await reader.readexactly(length) if length else b""
        if length:
            payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

        if is_control:
            return opcode, payload

        if opcode != 0x0:
            if msg_opcode is not None:
                raise WSProtocolError(1002, "Unexpected new frame before continuation finished")
            msg_opcode = opcode
        else:
            if msg_opcode is None:
                raise WSProtocolError(1002, "Unexpected continuation frame")

        fragments.append(payload)
        total_len += length

        if fin:
            return msg_opcode, b"".join(fragments)


# ---------------------------------------------------------------------------
# Global State
# ---------------------------------------------------------------------------

ROOMS: Dict[str, "Room"] = {}
CLIENTS: Dict[str, "Client"] = {}
IP_CONNS: Dict[str, int] = defaultdict(int)


def generate_room_code() -> str:
    for _ in range(200):
        code = "".join(random.choice(CODE_ALPHABET) for _ in range(4))
        if code not in ROOMS:
            return code
    raise RuntimeError("Unable to allocate unique room code")


def generate_client_id() -> str:
    alphabet = string.ascii_lowercase + string.digits
    while True:
        cid = "p_" + "".join(random.choice(alphabet) for _ in range(6))
        if cid not in CLIENTS:
            return cid


# ---------------------------------------------------------------------------
# Client & Room Models
# ---------------------------------------------------------------------------

class Client:
    def __init__(self, cid: str, ip: str, writer: asyncio.StreamWriter):
        self.id = cid
        self.ip = ip
        self.writer = writer
        self.name = f"Racer-{cid[-3:]}"
        self.color = "#e63946"
        self.number = random.randint(1, 99)
        self.ready = False
        self.room: Optional["Room"] = None
        self.closed = False
        self.last_seen = time.monotonic()

        # Race progress tracking
        self.lap = 0
        self.s = 0.0
        self.finished = False
        self.finish_time: Optional[float] = None
        self.lap_times: List[float] = []

        # Rate limiting
        self.state_tokens = STATE_BURST_TOKENS
        self.state_last_ts = time.monotonic()
        self.ctrl_window_ts = time.monotonic()
        self.ctrl_count = 0

        # Password brute-force guard
        self.pw_fails = 0
        self.pw_lock_until = 0.0

    def reset_race_state(self):
        self.lap = 0
        self.s = 0.0
        self.finished = False
        self.finish_time = None
        self.lap_times = []

    def allow_state_packet(self) -> bool:
        now = time.monotonic()
        elapsed = now - self.state_last_ts
        self.state_last_ts = now
        self.state_tokens = min(STATE_BURST_TOKENS, self.state_tokens + elapsed * STATE_RATE_HZ)
        if self.state_tokens >= 1.0:
            self.state_tokens -= 1.0
            return True
        return False

    def allow_control_msg(self) -> bool:
        now = time.monotonic()
        if now - self.ctrl_window_ts >= 1.0:
            self.ctrl_window_ts = now
            self.ctrl_count = 0
        self.ctrl_count += 1
        return self.ctrl_count <= CONTROL_RATE_LIMIT

    async def send(self, obj: dict):
        if self.closed:
            return
        try:
            self.writer.write(encode_ws_frame(json.dumps(obj, separators=(",", ":"))))
            await self.writer.drain()
        except Exception:
            self.closed = True

    def public_info(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "color": self.color,
            "number": self.number,
            "ready": self.ready,
        }


class Room:
    def __init__(self, code: str, host: Client, password: str = "", laps: int = 5, ai_count: int = 7):
        self.code = code
        self.password = password
        self.host_id = host.id
        self.clients: Dict[str, Client] = {}
        self.state = "lobby"  # lobby | countdown | racing | finished
        self.laps = laps if laps in VALID_LAPS else 5
        self.ai_count = max(0, min(11, ai_count))
        self.race_start_ms = 0
        self.ai_progress: Dict[str, dict] = {}  # ai_id -> {id, name, number, color, lap, s}

        self._countdown_task: Optional[asyncio.Task] = None
        self._standings_task: Optional[asyncio.Task] = None
        self._finish_grace_task: Optional[asyncio.Task] = None
        self._lobby_reset_task: Optional[asyncio.Task] = None

    def clamp_ai_count(self):
        max_ai = max(0, min(11, MAX_FIELD_SIZE - len(self.clients)))
        if self.ai_count > max_ai:
            self.ai_count = max_ai

    def snapshot(self) -> dict:
        return {
            "type": "room",
            "code": self.code,
            "hostId": self.host_id,
            "hasPassword": bool(self.password),
            "players": [c.public_info() for c in self.clients.values()],
            "laps": self.laps,
            "aiCount": self.ai_count,
            "state": self.state,
        }

    def _cancel_task(self, attr: str):
        task: Optional[asyncio.Task] = getattr(self, attr, None)
        if task and not task.done():
            task.cancel()
        setattr(self, attr, None)

    def cancel_all_tasks(self):
        self._cancel_task("_countdown_task")
        self._cancel_task("_standings_task")
        self._cancel_task("_finish_grace_task")
        self._cancel_task("_lobby_reset_task")

    async def broadcast(self, obj: dict, exclude_id: Optional[str] = None):
        frame = encode_ws_frame(json.dumps(obj, separators=(",", ":")))
        dead: List[str] = []
        targets = []
        for cid, c in list(self.clients.items()):
            if cid == exclude_id:
                continue
            if c.closed:
                dead.append(cid)
                continue
            try:
                c.writer.write(frame)
                targets.append((cid, c))
            except Exception:
                c.closed = True
                dead.append(cid)
        for cid, c in targets:
            if not c.closed:
                try:
                    await c.writer.drain()
                except Exception:
                    c.closed = True
                    dead.append(cid)
        for cid in set(dead):
            await self.remove_client(cid, notify_self=False)

    async def broadcast_room(self):
        await self.broadcast(self.snapshot())

    async def add_client(self, client: Client) -> bool:
        if len(self.clients) >= MAX_HUMANS_PER_ROOM:
            await client.send({
                "type": "error",
                "code": "ROOM_FULL",
                "msg": f"Room is full (max {MAX_HUMANS_PER_ROOM} players).",
            })
            return False
        client.ready = False
        client.reset_race_state()
        client.room = self
        self.clients[client.id] = client
        self.clamp_ai_count()
        log.info("Client %s (%s) joined room %s (%d/%d)", client.id, client.name, self.code, len(self.clients), MAX_HUMANS_PER_ROOM)
        await self.broadcast_room()
        return True

    async def remove_client(self, cid: str, notify_self: bool = False):
        client = self.clients.pop(cid, None)
        if client is None:
            return
        client.room = None
        client.ready = False
        log.info("Client %s left room %s (remaining=%d)", cid, self.code, len(self.clients))

        if notify_self and not client.closed:
            await client.send({"type": "left", "id": cid})

        if not self.clients:
            self.cancel_all_tasks()
            ROOMS.pop(self.code, None)
            log.info("Room %s closed (empty)", self.code)
            return

        if self.host_id == cid:
            self.host_id = next(iter(self.clients.keys()))
            log.info("Room %s host migrated to %s", self.code, self.host_id)

        await self.broadcast({"type": "left", "id": cid})

        if self.state == "racing" and all(c.finished for c in self.clients.values()):
            await self.finalize_race()
        else:
            await self.broadcast_room()

    async def start_race(self, force: bool = False) -> Optional[str]:
        if self.state == "finished":
            self._cancel_task("_lobby_reset_task")
            self.state = "lobby"
        if self.state != "lobby":
            return "Race is already in progress."

        # Check ready flags for non-host players unless host forces
        if not force:
            not_ready = [c.name for cid, c in self.clients.items() if cid != self.host_id and not c.ready]
            if not_ready:
                return f"Waiting for players to ready up: {', '.join(not_ready)}."

        self.cancel_all_tasks()
        self.state = "countdown"
        self.ai_progress.clear()
        for c in self.clients.values():
            c.reset_race_state()

        start_at = now_ms() + COUNTDOWN_MS
        self.race_start_ms = start_at
        log.info("Room %s countdown started (laps=%d, ai=%d, startAt=%d)", self.code, self.laps, self.ai_count, start_at)

        await self.broadcast_room()
        await self.broadcast({"type": "countdown", "startAt": start_at})
        self._countdown_task = asyncio.create_task(self._run_countdown(start_at))
        return None

    async def _run_countdown(self, start_at: int):
        try:
            delay = max(0.0, (start_at - now_ms()) / 1000.0)
            await asyncio.sleep(delay)
            if self.state != "countdown" or not self.clients:
                return
            self.state = "racing"
            log.info("Room %s green flag (racing)", self.code)
            await self.broadcast_room()
            self._standings_task = asyncio.create_task(self._standings_loop())
        except asyncio.CancelledError:
            pass

    def build_standings(self) -> List[dict]:
        entries = []
        for c in self.clients.values():
            entries.append({
                "id": c.id,
                "name": c.name,
                "number": c.number,
                "color": c.color,
                "lap": c.lap,
                "s": round(c.s, 1),
                "finished": c.finished,
                "time": c.finish_time,
                "isAI": False,
                "_sort": (
                    0 if c.finished else 1,
                    c.finish_time if c.finished and c.finish_time is not None else 0.0,
                    -(c.lap + c.s / TRACK_LENGTH),
                ),
            })

        for ai in self.ai_progress.values():
            entries.append({
                "id": ai["id"],
                "name": ai["name"],
                "number": ai["number"],
                "color": ai["color"],
                "lap": ai["lap"],
                "s": round(ai["s"], 1),
                "finished": False,
                "time": None,
                "isAI": True,
                "_sort": (1, 0.0, -(ai["lap"] + ai["s"] / TRACK_LENGTH)),
            })

        entries.sort(key=lambda e: e["_sort"])
        rows = []
        for idx, e in enumerate(entries, start=1):
            rows.append({
                "pos": idx,
                "id": e["id"],
                "name": e["name"],
                "number": e["number"],
                "color": e["color"],
                "lap": e["lap"],
                "s": e["s"],
                "finished": e["finished"],
                "time": e["time"],
                "isAI": e["isAI"],
            })
        return rows

    async def _standings_loop(self):
        interval = 1.0 / STANDINGS_HZ
        try:
            while self.state == "racing" and self.clients:
                await asyncio.sleep(interval)
                if self.state != "racing" or not self.clients:
                    break
                await self.broadcast({"type": "standings", "rows": self.build_standings()})
        except asyncio.CancelledError:
            pass

    def update_car_progress(self, client: Client, lap: int, s: float):
        if lap > client.lap:
            client.lap = lap
            client.s = s
        elif lap == client.lap:
            client.s = s

    def update_ai_progress(self, ai_list: List[dict]):
        for idx, item in enumerate(ai_list):
            aid = item["id"]
            existing = self.ai_progress.get(aid)
            name = item.get("name") or (existing["name"] if existing else f"AI {idx + 1}")
            number = item.get("number") or (existing["number"] if existing else (20 + idx))
            color = item.get("color") or (existing["color"] if existing else "#8899aa")
            self.ai_progress[aid] = {
                "id": aid,
                "name": name,
                "number": number,
                "color": color,
                "lap": item["l"],
                "s": item["s"],
            }

    async def record_lap(self, client: Client, lap: int, lap_time: float):
        if self.state not in ("countdown", "racing"):
            return
        if lap > client.lap:
            client.lap = lap
            client.s = 0.0
        if lap_time > 0:
            client.lap_times.append(round(lap_time, 3))

    async def record_finish(self, client: Client, finish_time: float):
        if self.state not in ("countdown", "racing") or client.finished:
            return
        if not (math.isfinite(finish_time) and finish_time > 0):
            elapsed = max(0.1, (now_ms() - self.race_start_ms) / 1000.0)
            finish_time = elapsed
        client.finished = True
        client.finish_time = round(finish_time, 3)
        client.lap = max(client.lap, self.laps)
        log.info("Room %s: %s finished in %.3fs", self.code, client.name, client.finish_time)

        # Broadcast updated standings immediately on finish
        await self.broadcast({"type": "standings", "rows": self.build_standings()})

        if all(c.finished for c in self.clients.values()):
            await self.finalize_race()
        elif self._finish_grace_task is None:
            self._finish_grace_task = asyncio.create_task(self._finish_grace_timer())

    async def _finish_grace_timer(self):
        try:
            await asyncio.sleep(FINISH_GRACE_SEC)
            if self.state == "racing":
                log.info("Room %s finish grace timer expired; finalizing race", self.code)
                await self.finalize_race()
        except asyncio.CancelledError:
            pass

    async def finalize_race(self):
        if self.state == "finished":
            return
        self.state = "finished"
        self._cancel_task("_countdown_task")
        self._cancel_task("_standings_task")
        self._cancel_task("_finish_grace_task")

        ordered = sorted(
            self.clients.values(),
            key=lambda c: (
                0 if c.finished else 1,
                c.finish_time if c.finished and c.finish_time is not None else 0.0,
                -(c.lap + c.s / TRACK_LENGTH),
            ),
        )
        results = []
        for idx, c in enumerate(ordered, start=1):
            results.append({
                "id": c.id,
                "name": c.name,
                "number": c.number,
                "color": c.color,
                "time": c.finish_time,
                "pos": idx,
                "lap": c.lap,
                "dnf": not c.finished,
            })

        log.info("Room %s finished (%d players)", self.code, len(results))
        await self.broadcast({"type": "finish", "results": results})
        await self.broadcast_room()
        self._lobby_reset_task = asyncio.create_task(self._auto_return_to_lobby())

    async def _auto_return_to_lobby(self):
        try:
            await asyncio.sleep(LOBBY_AUTO_RESET_SEC)
            if self.state == "finished" and self.clients:
                await self.return_to_lobby()
        except asyncio.CancelledError:
            pass

    async def return_to_lobby(self):
        self.cancel_all_tasks()
        self.state = "lobby"
        self.ai_progress.clear()
        for c in self.clients.values():
            c.ready = False
            c.reset_race_state()
        await self.broadcast_room()


# ---------------------------------------------------------------------------
# WebSocket Message Router
# ---------------------------------------------------------------------------

async def handle_ws_message(client: Client, msg: dict):
    if not isinstance(msg, dict):
        return
    mtype = msg.get("type")
    if not isinstance(mtype, str):
        return

    # Time-sync ping/pong (not subject to state rate limit)
    if mtype == "ping":
        if not client.allow_control_msg():
            return
        t_val = msg.get("t", 0)
        if isinstance(t_val, bool) or not isinstance(t_val, (int, float)) or not math.isfinite(t_val):
            t_val = 0
        await client.send({"type": "pong", "t": t_val, "serverTime": now_ms()})
        return

    # High-frequency telemetry relay (40 Hz cap)
    if mtype == "state":
        room = client.room
        if not room or room.state not in ("countdown", "racing"):
            return
        if not client.allow_state_packet():
            return  # silently drop above 40 Hz

        validated = validate_car_packet(msg)
        if validated is None:
            return

        room.update_car_progress(client, validated["l"], validated["s"])

        # Host may include simulated AI cars in packet.ai
        ai_raw = msg.get("ai")
        if client.id == room.host_id and isinstance(ai_raw, list):
            ai_clean = []
            for item in ai_raw[:11]:
                if not isinstance(item, dict):
                    continue
                aid = item.get("id")
                if not isinstance(aid, str):
                    continue
                aid = CTRL_CHARS_RE.sub("", aid).strip()[:24]
                if not aid:
                    continue
                v_ai = validate_car_packet(item)
                if v_ai is None:
                    continue
                v_ai["id"] = aid
                if "name" in item:
                    v_ai["name"] = sanitize_name(item.get("name"), aid)
                if "number" in item:
                    v_ai["number"] = sanitize_number(item.get("number"), 20)
                if "color" in item:
                    v_ai["color"] = sanitize_color(item.get("color"), "#8899aa")
                ai_clean.append(v_ai)
            if ai_clean:
                validated["ai"] = ai_clean
                room.update_ai_progress(ai_clean)

        out = {"type": "state", "id": client.id, "serverTime": now_ms()}
        out.update(validated)
        await room.broadcast(out, exclude_id=client.id)
        return

    # Control messages rate limit
    if not client.allow_control_msg():
        await client.send({"type": "error", "code": "RATE_LIMITED", "msg": "Too many requests. Slow down."})
        return

    if mtype == "createRoom":
        if len(ROOMS) >= MAX_ROOMS:
            await client.send({"type": "error", "code": "SERVER_FULL", "msg": "Server room limit reached. Try again shortly."})
            return
        if client.room:
            await client.room.remove_client(client.id, notify_self=False)

        client.number = sanitize_number(msg.get("number"), client.number)
        client.name = sanitize_name(msg.get("name"), f"Driver {client.number}")
        client.color = sanitize_color(msg.get("color"), client.color)

        password = sanitize_password(msg.get("password", ""))
        laps = _finite_int(msg.get("laps", 5), 1, 100, 5)
        if laps not in VALID_LAPS:
            laps = 5
        ai_count = _finite_int(msg.get("aiCount", 7), 0, 11, 7)

        try:
            code = generate_room_code()
        except RuntimeError:
            await client.send({"type": "error", "code": "SERVER_FULL", "msg": "Could not allocate room code."})
            return

        room = Room(code, client, password=password, laps=laps, ai_count=ai_count)
        ROOMS[code] = room
        log.info("Room %s created by %s (laps=%d, ai=%d, protected=%s)", code, client.id, room.laps, room.ai_count, bool(password))
        await room.add_client(client)
        return

    if mtype == "joinRoom":
        now = time.monotonic()
        if now < client.pw_lock_until:
            await client.send({"type": "error", "code": "PW_LOCKED", "msg": "Too many wrong passwords. Please wait a moment."})
            return

        raw_code = msg.get("code", "")
        code = CTRL_CHARS_RE.sub("", raw_code).strip().upper()[:8] if isinstance(raw_code, str) else ""
        room = ROOMS.get(code)
        if not room:
            await client.send({"type": "error", "code": "ROOM_NOT_FOUND", "msg": f"Room '{code}' not found."})
            return

        provided_pw = sanitize_password(msg.get("password", ""))
        if room.password and not hmac.compare_digest(room.password, provided_pw):
            client.pw_fails += 1
            if client.pw_fails >= 5:
                client.pw_lock_until = now + 15.0
                client.pw_fails = 0
            await client.send({"type": "error", "code": "WRONG_PASSWORD", "msg": "Incorrect room password."})
            return
        client.pw_fails = 0

        if room.state != "lobby":
            await client.send({"type": "error", "code": "IN_PROGRESS", "msg": f"Room '{code}' is currently racing. Try again after the race."})
            return

        if len(room.clients) >= MAX_HUMANS_PER_ROOM:
            await client.send({"type": "error", "code": "ROOM_FULL", "msg": f"Room '{code}' is full (max {MAX_HUMANS_PER_ROOM} players)."})
            return

        if client.room:
            await client.room.remove_client(client.id, notify_self=False)

        client.number = sanitize_number(msg.get("number"), client.number)
        client.name = sanitize_name(msg.get("name"), f"Driver {client.number}")
        client.color = sanitize_color(msg.get("color"), client.color)
        await room.add_client(client)
        return

    if mtype == "leaveRoom":
        if client.room:
            await client.room.remove_client(client.id, notify_self=True)
        return

    if mtype == "setReady":
        room = client.room
        if not room or room.state != "lobby":
            return
        client.ready = bool(msg.get("ready", False))
        await room.broadcast_room()
        return

    if mtype == "configure":
        room = client.room
        if not room:
            return
        if room.host_id != client.id:
            await client.send({"type": "error", "code": "NOT_HOST", "msg": "Only the host can change room settings."})
            return
        if room.state == "finished":
            await room.return_to_lobby()
        if room.state != "lobby":
            await client.send({"type": "error", "code": "IN_PROGRESS", "msg": "Cannot change settings during a race."})
            return
        if "laps" in msg:
            laps = _finite_int(msg.get("laps"), 1, 100, room.laps)
            if laps in VALID_LAPS:
                room.laps = laps
        if "aiCount" in msg:
            room.ai_count = _finite_int(msg.get("aiCount"), 0, 11, room.ai_count)
            room.clamp_ai_count()
        await room.broadcast_room()
        return

    if mtype == "startRace":
        room = client.room
        if not room:
            return
        if room.host_id != client.id:
            await client.send({"type": "error", "code": "NOT_HOST", "msg": "Only the host can start the race."})
            return
        force = bool(msg.get("force", False))
        err = await room.start_race(force=force)
        if err:
            await client.send({"type": "error", "code": "NOT_READY", "msg": err})
        return

    if mtype == "returnToLobby":
        room = client.room
        if not room:
            return
        if room.host_id != client.id:
            await client.send({"type": "error", "code": "NOT_HOST", "msg": "Only the host can return the room to lobby."})
            return
        await room.return_to_lobby()
        return

    if mtype == "lap":
        room = client.room
        if not room or room.state not in ("countdown", "racing"):
            return
        lap_num = _finite_int(msg.get("lap", 0), 1, 100, 0)
        lap_time = _finite_float(msg.get("time", 0.0), 0.0, 36000.0, 0.0)
        if lap_num > 0:
            await room.record_lap(client, lap_num, lap_time)
        return

    if mtype == "finish":
        room = client.room
        if not room or room.state not in ("countdown", "racing"):
            return
        fin_time = _finite_float(msg.get("time", 0.0), 0.0, 86400.0, 0.0)
        await room.record_finish(client, fin_time)
        return

    if mtype == "rocket":
        room = client.room
        if not room or room.state != "racing":
            return
        raw_tid = msg.get("targetId", "")
        target_id = CTRL_CHARS_RE.sub("", raw_tid).strip()[:32] if isinstance(raw_tid, str) else ""
        await room.broadcast(
            {"type": "rocket", "fromId": client.id, "targetId": target_id},
            exclude_id=client.id,
        )
        return


# ---------------------------------------------------------------------------
# HTTP & WebSocket Connection Handler
# ---------------------------------------------------------------------------

async def write_http_response(
    writer: asyncio.StreamWriter,
    status: str,
    headers: List[str],
    body: bytes = b"",
    head_only: bool = False,
):
    raw = (
        f"HTTP/1.1 {status}\r\n"
        + "".join(f"{h}\r\n" for h in headers)
        + SEC_HEADERS
        + "Connection: close\r\n\r\n"
    ).encode("ascii")
    if head_only or not body:
        writer.write(raw)
    else:
        writer.write(raw + body)
    await writer.drain()


def extract_client_ip(headers: Dict[str, str], writer: asyncio.StreamWriter) -> str:
    xff = headers.get("x-forwarded-for", "")
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first
    peer = writer.get_extra_info("peername")
    return peer[0] if peer else "unknown"


async def handle_ws_connection(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    headers: Dict[str, str],
    ip: str,
):
    if len(CLIENTS) >= MAX_CLIENTS:
        await write_http_response(writer, "503 Service Unavailable", ["Content-Length: 0"])
        return
    if IP_CONNS[ip] >= MAX_CONNS_PER_IP:
        log.warning("IP connection limit reached for %s", ip)
        await write_http_response(writer, "429 Too Many Requests", ["Content-Length: 0"])
        return

    ws_key = headers.get("sec-websocket-key", "").strip()
    if not ws_key:
        await write_http_response(writer, "400 Bad Request", ["Content-Length: 0"])
        return

    accept = base64.b64encode(hashlib.sha1((ws_key + WS_MAGIC).encode("utf-8")).digest()).decode("ascii")
    resp = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
    ).encode("ascii")
    writer.write(resp)
    await writer.drain()

    cid = generate_client_id()
    client = Client(cid, ip, writer)
    CLIENTS[cid] = client
    IP_CONNS[ip] += 1
    log.info("WS connected: %s from %s (online=%d)", cid, ip, len(CLIENTS))

    try:
        await client.send({"type": "welcome", "id": cid, "serverTime": now_ms()})

        while not client.closed:
            try:
                opcode, payload = await asyncio.wait_for(read_ws_message(reader), timeout=WS_PING_INTERVAL)
            except asyncio.TimeoutError:
                if time.monotonic() - client.last_seen > WS_IDLE_TIMEOUT:
                    log.info("WS idle timeout: %s", cid)
                    try:
                        writer.write(encode_close_frame(1001, "Idle timeout"))
                        await writer.drain()
                    except Exception:
                        pass
                    break
                # Send WebSocket ping frame to keep connection alive / detect dead peer
                try:
                    writer.write(encode_ws_frame(b"hb", opcode=0x9))
                    await writer.drain()
                except Exception:
                    break
                continue

            client.last_seen = time.monotonic()

            if opcode == 0x8:  # Close
                try:
                    writer.write(encode_close_frame(1000))
                    await writer.drain()
                except Exception:
                    pass
                break
            if opcode == 0x9:  # Ping -> Pong
                writer.write(encode_ws_frame(payload[:125], opcode=0xA))
                await writer.drain()
                continue
            if opcode == 0xA:  # Pong
                continue
            if opcode == 0x1:  # Text JSON
                try:
                    msg = json.loads(payload.decode("utf-8"))
                except Exception:
                    continue
                await handle_ws_message(client, msg)

    except WSProtocolError as exc:
        log.warning("WS protocol error (%s) for %s: %s", exc.code, cid, exc)
        try:
            writer.write(encode_close_frame(exc.code, str(exc)))
            await writer.drain()
        except Exception:
            pass
    except (asyncio.IncompleteReadError, ConnectionError, OSError):
        pass
    except Exception:
        log.exception("Unexpected error in WS loop for %s", cid)
    finally:
        client.closed = True
        CLIENTS.pop(cid, None)
        IP_CONNS[ip] = max(0, IP_CONNS[ip] - 1)
        if IP_CONNS[ip] == 0:
            IP_CONNS.pop(ip, None)
        if client.room:
            await client.room.remove_client(cid, notify_self=False)
        log.info("WS disconnected: %s (online=%d)", cid, len(CLIENTS))


async def handle_connection(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    try:
        raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        if len(raw_head) > MAX_HTTP_HEADER:
            await write_http_response(writer, "431 Request Header Fields Too Large", ["Content-Length: 0"])
            return
    except Exception:
        writer.close()
        return

    try:
        lines = raw_head.decode("latin1", errors="ignore").split("\r\n")
        if not lines or " " not in lines[0]:
            writer.close()
            return
        req_parts = lines[0].split(" ")
        if len(req_parts) < 2:
            writer.close()
            return
        method, raw_path = req_parts[0].upper(), req_parts[1]
        path = raw_path.split("?", 1)[0]

        headers: Dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        ip = extract_client_ip(headers, writer)

        # WebSocket upgrade on /ws
        if path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
            await handle_ws_connection(reader, writer, headers, ip)
            return

        # Health check endpoint
        if path == "/healthz" and method in ("GET", "HEAD"):
            body = json.dumps({
                "ok": True,
                "clients": len(CLIENTS),
                "rooms": len(ROOMS),
            }, separators=(",", ":")).encode("utf-8")
            await write_http_response(
                writer,
                "200 OK",
                [
                    "Content-Type: application/json; charset=utf-8",
                    f"Content-Length: {len(body)}",
                    "Cache-Control: no-store",
                ],
                body=body,
                head_only=(method == "HEAD"),
            )
            return

        # Favicon -> 204 No Content
        if path == "/favicon.ico" and method in ("GET", "HEAD"):
            await write_http_response(
                writer,
                "204 No Content",
                ["Cache-Control: public, max-age=86400"],
            )
            return

        # Allowlisted static files
        if method in ("GET", "HEAD") and path in ALLOWED_FILES:
            rel_path = ALLOWED_FILES[path]
            cached = get_cached_static(rel_path)
            if cached is not None:
                _, _, raw, gz, etag_raw, etag_gz = cached
                ext = Path(rel_path).suffix.lower()
                ctype = MIME_TYPES.get(ext, "application/octet-stream")
                accepts_gzip = "gzip" in headers.get("accept-encoding", "").lower()
                use_gzip = bool(accepts_gzip and gz is not None)
                payload = gz if use_gzip else raw
                etag = etag_gz if use_gzip else etag_raw

                if ext == ".html":
                    cache_ctl = "no-cache"
                elif rel_path.startswith("src/vendor/"):
                    cache_ctl = "public, max-age=300"
                else:
                    cache_ctl = "public, max-age=60"

                resp_headers = [
                    f"Cache-Control: {cache_ctl}",
                    f"ETag: {etag}",
                ]
                if ext in COMPRESSIBLE_EXTS:
                    resp_headers.append("Vary: Accept-Encoding")

                if etag_matches(headers.get("if-none-match", ""), etag):
                    await write_http_response(writer, "304 Not Modified", resp_headers)
                    return

                resp_headers.append(f"Content-Type: {ctype}")
                if use_gzip:
                    resp_headers.append("Content-Encoding: gzip")
                resp_headers.append(f"Content-Length: {len(payload)}")

                await write_http_response(
                    writer,
                    "200 OK",
                    resp_headers,
                    body=payload,
                    head_only=(method == "HEAD"),
                )
                return

        # 404 Not Found
        not_found = b"404 Not Found"
        await write_http_response(
            writer,
            "404 Not Found",
            [
                "Content-Type: text/plain; charset=utf-8",
                f"Content-Length: {len(not_found)}",
                "Cache-Control: no-store",
            ],
            body=not_found,
            head_only=(method == "HEAD"),
        )
    except Exception:
        log.exception("HTTP handler error")
    finally:
        try:
            writer.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------

async def main():
    server = await asyncio.start_server(handle_connection, HOST, PORT)
    log.info("Oval Thunder server listening on http://%s:%d (ws path: /ws)", HOST, PORT)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        log.info("Server stopped.")
