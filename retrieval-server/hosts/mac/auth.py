"""The per-launch token on every request, both ways (auth contract v2).

Headers:
  X-Engine-Nonce:     16 random bytes as 32 lowercase hex characters
  X-Engine-Time:      unix seconds, a decimal integer
  X-Engine-Partition: the account id. Required on every call the sidecar
                      makes to Electron; optional on Electron's calls, where,
                      when present, it must equal the X-Identity partition
  X-Engine-Auth:      hex(HMAC-SHA256(token, METHOD + "\n" + TARGET + "\n" +
                      NONCE + "\n" + TIME + "\n" + PARTITION))

TARGET is the path plus "?" and the query exactly as sent; PARTITION is the
header's value, or "" when the header is absent.

The key is the launch token's base64 text as UTF-8 bytes. A receiver
refuses, with 401 and the connection closed (a WebSocket upgrade with 401
before the handshake, or close 1008 where the server can't answer HTTP): a
malformed or non-ASCII header, a bad MAC, a time more than 300 s from its
clock, a nonce already seen before its signed time + 300 s, and any request
while its nonce store (200,000) is full: it refuses rather than forget a
nonce early.
"""
import hashlib
import heapq
import hmac
import json
import re
import secrets
import threading
import time
from collections import OrderedDict

NONCE_HEADER = "x-engine-nonce"
TIME_HEADER = "x-engine-time"
PARTITION_HEADER = "x-engine-partition"
AUTH_HEADER = "x-engine-auth"
IDENTITY_HEADER = "x-identity"
_NONCE = re.compile(r"^[0-9a-f]{32}$")
_MAC = re.compile(r"^[0-9a-f]{64}$")
_TIME = re.compile(r"^[0-9]{1,12}$")
_PARTITION = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
SKEW_SEC = 300
NONCE_CAPACITY = 200_000


def mac(token: bytes, method: str, target: str, nonce: str, at: str, partition: str = "") -> str:
    message = f"{method.upper()}\n{target}\n{nonce}\n{at}\n{partition}".encode()
    return hmac.new(token, message, hashlib.sha256).hexdigest()


def headers(token: bytes, method: str, target: str, partition: str | None) -> dict[str, str]:
    nonce = secrets.token_hex(16)
    at = str(int(time.time()))
    out = {"X-Engine-Nonce": nonce, "X-Engine-Time": at,
           "X-Engine-Auth": mac(token, method, target, nonce, at, partition or "")}
    if partition:
        out["X-Engine-Partition"] = partition
    return out


class NonceCache:
    """Nonces seen within the window. Each is kept until its own signed time
    plus SKEW_SEC, after which its time alone refuses a replay."""

    def __init__(self, capacity: int = NONCE_CAPACITY, clock=time.time):
        self._seen: dict[str, float] = {}
        self._expiries: list[tuple[float, str]] = []
        self._capacity = capacity
        self._clock = clock
        self._lock = threading.Lock()

    def first_use(self, nonce: str, signed_at: float) -> bool:
        """True the first time a nonce is seen within the window; it is then
        remembered. False for a replay, and for every nonce while the store is
        full of unexpired ones (it refuses rather than forget one early)."""
        now = self._clock()
        with self._lock:
            while self._expiries and self._expiries[0][0] <= now:
                _, old = heapq.heappop(self._expiries)
                if self._seen.get(old, now + 1) <= now:
                    del self._seen[old]
            if nonce in self._seen or len(self._seen) >= self._capacity:
                return False
            expires = signed_at + SKEW_SEC
            self._seen[nonce] = expires
            heapq.heappush(self._expiries, (expires, nonce))
            return True

    def __len__(self) -> int:
        return len(self._seen)


def _ascii(value):
    if value is None:
        return None
    try:
        value.encode("ascii")
    except UnicodeEncodeError:
        return False
    return value


class Verifier:
    def __init__(self, token: bytes, nonces: NonceCache | None = None, clock=time.time):
        self._token = token
        self.nonces = nonces or NonceCache(clock=clock)
        self._clock = clock

    def verify(self, method: str, target: str, nonce, at, given, partition=None) -> bool:
        nonce, at, given, partition = (_ascii(v) for v in (nonce, at, given, partition))
        if False in (nonce, at, given, partition):
            return False
        if not nonce or not _NONCE.match(nonce) or not at or not _TIME.match(at) or not given or not _MAC.match(given):
            return False
        if partition is not None and not _PARTITION.match(partition):
            return False
        if abs(self._clock() - int(at)) > SKEW_SEC:
            return False
        try:
            ok = hmac.compare_digest(mac(self._token, method, target, nonce, at, partition or ""), given)
        except TypeError:
            return False
        return ok and self.nonces.first_use(nonce, int(at))


def _identity_partition(raw):
    try:
        value = json.loads(raw or "")
    except ValueError:
        return None
    return value.get("partition") if isinstance(value, dict) else None


class AuthMiddleware:
    """ASGI middleware: every request must carry a valid MAC, a fresh time and
    nonce, and no partition other than its identity's."""

    def __init__(self, app, verifier: Verifier, *, require_partition: bool = False):
        """The sidecar's API: the partition is optional and must match X-Identity.
        require_partition: Electron's side, where every call names its partition."""
        self.app = app
        self.verifier = verifier
        self.require_partition = require_partition

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            return await self.app(scope, receive, send)
        if self._allowed(scope):
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            if "websocket.http.response" in (scope.get("extensions") or {}):
                body = b'{"code":"ENGINE_UNAUTHORIZED"}'
                await send({"type": "websocket.http.response.start", "status": 401, "headers": [
                    (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
                await send({"type": "websocket.http.response.body", "body": body})
            else:
                await send({"type": "websocket.close", "code": 1008})
            return
        body = b'{"code":"ENGINE_UNAUTHORIZED"}'
        await send({"type": "http.response.start", "status": 401, "headers": [
            (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
            (b"connection", b"close"),
        ]})
        await send({"type": "http.response.body", "body": body})

    def _allowed(self, scope) -> bool:
        try:
            hdrs = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers") or []}
            method = scope.get("method", "GET") if scope["type"] == "http" else "GET"
            raw_path = scope.get("raw_path")
            path = raw_path.decode("latin-1") if raw_path else scope.get("path", "")
            query = (scope.get("query_string") or b"").decode("latin-1")
            target = f"{path}?{query}" if query else path
            partition = hdrs.get(PARTITION_HEADER)
            if not self.verifier.verify(method, target, hdrs.get(NONCE_HEADER), hdrs.get(TIME_HEADER),
                                        hdrs.get(AUTH_HEADER), partition):
                return False
            if self.require_partition:
                return partition is not None
            return partition is None or _identity_partition(hdrs.get(IDENTITY_HEADER)) == partition
        except (TypeError, ValueError, UnicodeError):
            return False
