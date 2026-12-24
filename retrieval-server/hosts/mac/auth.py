"""The per-launch token on every request, both ways.

X-Engine-Nonce: 16 random bytes as 32 hex characters.
X-Engine-Auth:  hex(HMAC-SHA256(token, method + "\n" + target + "\n" + nonce)),
where target is the request target exactly as sent: the path, plus "?" and
the query when there is one. A receiver also accepts the MAC over the path
alone, so a sender that signs only the path still gets in.

A bad MAC, a malformed nonce or a nonce seen in the last 10 minutes (the last
10,000 kept) is refused with 401 and the connection is closed.
"""
import hashlib
import hmac
import re
import secrets
import threading
import time
from collections import OrderedDict

NONCE_HEADER = "x-engine-nonce"
AUTH_HEADER = "x-engine-auth"
_NONCE = re.compile(r"^[0-9a-f]{32}$")
NONCE_TTL_SEC = 600.0
NONCE_CAPACITY = 10_000


def mac(token: bytes, method: str, target: str, nonce: str) -> str:
    message = f"{method.upper()}\n{target}\n{nonce}".encode()
    return hmac.new(token, message, hashlib.sha256).hexdigest()


def headers(token: bytes, method: str, target: str) -> dict[str, str]:
    nonce = secrets.token_hex(16)
    return {"X-Engine-Nonce": nonce, "X-Engine-Auth": mac(token, method, target, nonce)}


class NonceCache:
    def __init__(self, capacity: int = NONCE_CAPACITY, ttl: float = NONCE_TTL_SEC, clock=time.monotonic):
        self._seen: OrderedDict[str, float] = OrderedDict()
        self._capacity = capacity
        self._ttl = ttl
        self._clock = clock
        self._lock = threading.Lock()

    def first_use(self, nonce: str) -> bool:
        """True the first time a nonce is seen; it is then remembered."""
        now = self._clock()
        with self._lock:
            while self._seen:
                oldest, at = next(iter(self._seen.items()))
                if now - at < self._ttl and len(self._seen) < self._capacity:
                    break
                del self._seen[oldest]
            if nonce in self._seen:
                return False
            self._seen[nonce] = now
            return True

    def __len__(self) -> int:
        return len(self._seen)


class Verifier:
    def __init__(self, token: bytes, nonces: NonceCache | None = None):
        self._token = token
        self.nonces = nonces or NonceCache()

    def verify(self, method: str, path: str, query: str, nonce: str | None, given: str | None) -> bool:
        if not nonce or not given or not _NONCE.match(nonce):
            return False
        target = f"{path}?{query}" if query else path
        ok = hmac.compare_digest(mac(self._token, method, target, nonce), given)
        if not ok and query:
            ok = hmac.compare_digest(mac(self._token, method, path, nonce), given)
        return ok and self.nonces.first_use(nonce)


class AuthMiddleware:
    """ASGI middleware: every HTTP request must carry a valid MAC and a fresh nonce."""

    def __init__(self, app, verifier: Verifier):
        self.app = app
        self.verifier = verifier

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            return await self.app(scope, receive, send)
        hdrs = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers") or []}
        method = scope.get("method", "GET") if scope["type"] == "http" else "GET"
        raw_path = scope.get("raw_path")
        path = raw_path.decode("latin-1") if raw_path else scope.get("path", "")
        query = (scope.get("query_string") or b"").decode("latin-1")
        if self.verifier.verify(method, path, query, hdrs.get(NONCE_HEADER), hdrs.get(AUTH_HEADER)):
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        body = b'{"code":"ENGINE_UNAUTHORIZED"}'
        await send({"type": "http.response.start", "status": 401, "headers": [
            (b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
            (b"connection", b"close"),
        ]})
        await send({"type": "http.response.body", "body": body})
