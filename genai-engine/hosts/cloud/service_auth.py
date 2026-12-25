"""The proxy's signature on every request it sends the engine (UA-679).

The engine trusts no network position: each request carries an HMAC under
ENGINE_SERVICE_KEY, the secret the proxy and the engine share, and a route
acts only for the identity that was signed.

Headers:
  X-Service-Timestamp: unix seconds, a decimal integer
  X-Service-Nonce:     16 random bytes as 32 lowercase hex characters
  X-Service-Signature: "v1=" + hex(HMAC-SHA256(key, CANONICAL))
  X-Service-Scope:     optional; "admin" for the operator-only routes

  CANONICAL = "v1" LF METHOD LF TARGET LF TIMESTAMP LF NONCE LF X-Customer-Id LF
              X-Client-App LF X-Runner-Id LF hex(SHA-256(body)) [LF X-Service-Scope]

TARGET is the path plus "?" and the query exactly as sent (the path alone
without a query). An absent identity header signs as "", the scope line is
there only when its header is, and an empty body hashes as SHA-256 of nothing.
The key is the variable's text as UTF-8, at least 32 characters.

Refused with 401 {"code": "SERVICE_UNAUTHORIZED"}: a missing signature (in
enforce mode), a bad one, a malformed or repeated signed header, a time more
than 300 s from this clock, a nonce already seen within its window. Refused
with 403 {"code": "SERVICE_CUSTOMER_MISMATCH"}: a customer_id in the JSON body
or the query that is not the signed X-Customer-Id. /health and /metrics are
exempt. ENGINE_SERVICE_AUTH=report lets an unsigned request through, logged
and counted, for a rollout. Without a key a production engine answers every
request 503 {"code": "SERVICE_AUTH_NOT_CONFIGURED"}; any other trusts the
headers and body it is sent (local development only).
"""
import hashlib
import heapq
import hmac
import json
import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from typing import Optional
from urllib.parse import parse_qsl

from fastapi import FastAPI, HTTPException
from prometheus_fastapi_instrumentator.routing import get_route_name
from starlette.requests import HTTPConnection

from encoding_library.observability import count

logger = logging.getLogger(__name__)

KEY_ENV = "ENGINE_SERVICE_KEY"
MODE_ENV = "ENGINE_SERVICE_AUTH"
ENFORCE = "enforce"
REPORT = "report"
MIN_KEY_LENGTH = 32
SKEW_SEC = 300
NONCE_CAPACITY = 100_000
EXEMPT_PATHS = frozenset({"/health", "/metrics"})
ADMIN_SCOPE = "admin"
STATE_KEY = "service_identity"

TIMESTAMP_HEADER = "x-service-timestamp"
NONCE_HEADER = "x-service-nonce"
SIGNATURE_HEADER = "x-service-signature"
SCOPE_HEADER = "x-service-scope"
CUSTOMER_HEADER = "x-customer-id"
CLIENT_APP_HEADER = "x-client-app"
RUNNER_HEADER = "x-runner-id"
_SIGNATURE_HEADERS = (TIMESTAMP_HEADER, NONCE_HEADER, SIGNATURE_HEADER)
_SIGNED_HEADERS = _SIGNATURE_HEADERS + (SCOPE_HEADER, CUSTOMER_HEADER, CLIENT_APP_HEADER, RUNNER_HEADER)

UNAUTHORIZED = "SERVICE_UNAUTHORIZED"
CUSTOMER_MISMATCH = "SERVICE_CUSTOMER_MISMATCH"
CUSTOMER_REQUIRED = "SERVICE_CUSTOMER_REQUIRED"
RUNNER_MISMATCH = "SERVICE_RUNNER_MISMATCH"
SCOPE_REQUIRED = "SERVICE_SCOPE_REQUIRED"
NOT_CONFIGURED = "SERVICE_AUTH_NOT_CONFIGURED"

_NONCE = re.compile(r"^[0-9a-f]{32}$")
_TIMESTAMP = re.compile(r"^[0-9]{1,12}$")
_SIGNATURE = re.compile(r"^v1=[0-9a-f]{64}$")
_WARN_EVERY_SEC = 60.0
_UNMATCHED = "unmatched"


@dataclass(frozen=True)
class ServiceIdentity:
    """Who a request acts for: signed, or (report mode, a keyless dev engine) as asserted."""
    customer_id: str = ""
    client_app: str = ""
    runner_id: str = ""
    scope: str = ""
    signed: bool = False


@dataclass(frozen=True)
class Settings:
    key: Optional[bytes]
    mode: str
    production: bool

    def __repr__(self) -> str:
        return f"Settings(key={'set' if self.key else 'unset'}, mode={self.mode}, production={self.production})"


def settings_from_env(environ=None) -> Settings:
    env = os.environ if environ is None else environ
    raw = (env.get(KEY_ENV) or "").strip()
    mode = (env.get(MODE_ENV) or ENFORCE).strip().lower()
    if mode not in (ENFORCE, REPORT):
        logger.warning("%s=%r is not enforce or report; enforcing", MODE_ENV, mode)
        mode = ENFORCE
    production = (env.get("APP_ENV") or "development").strip().lower() == "production"
    if raw and len(raw) < MIN_KEY_LENGTH:
        logger.error("%s is shorter than %d characters and is not used", KEY_ENV, MIN_KEY_LENGTH)
    key = raw.encode("utf-8") if len(raw) >= MIN_KEY_LENGTH else None
    return Settings(key=key, mode=mode, production=production)


def canonical(method: str, target: str, timestamp: str, nonce: str, customer_id: str, client_app: str,
              runner_id: str, body_sha256: str, scope: Optional[str] = None) -> bytes:
    lines = ["v1", method.upper(), target, timestamp, nonce, customer_id, client_app, runner_id, body_sha256]
    if scope is not None:
        lines.append(scope)
    return "\n".join(lines).encode("utf-8")


def signature(key: bytes, message: bytes) -> str:
    return "v1=" + hmac.new(key, message, hashlib.sha256).hexdigest()


def body_digest(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


class NonceStore:
    """Nonces seen within the window, each until its signed time plus SKEW_SEC,
    after which its time alone refuses a replay. Full of unexpired nonces, it
    refuses rather than forget one early. Per process: a replay that reaches
    another machine of the app within the window is not caught there."""

    def __init__(self, capacity: int = NONCE_CAPACITY, clock=time.time):
        self._seen: dict[str, float] = {}
        self._expiries: list[tuple[float, str]] = []
        self._capacity = capacity
        self._clock = clock
        self._lock = threading.Lock()

    def first_use(self, nonce: str, signed_at: int) -> bool:
        now = self._clock()
        with self._lock:
            while self._expiries and self._expiries[0][0] < now:
                _, old = heapq.heappop(self._expiries)
                if self._seen.get(old, now) < now:
                    del self._seen[old]
            if nonce in self._seen or len(self._seen) >= self._capacity:
                return False
            expires = signed_at + SKEW_SEC
            self._seen[nonce] = expires
            heapq.heappush(self._expiries, (expires, nonce))
            return True

    def __len__(self) -> int:
        return len(self._seen)


class _Refusal(Exception):
    def __init__(self, status: int, code: str, reason: str):
        super().__init__(status, code, reason)
        self.status, self.code, self.reason = status, code, reason


def _headers(scope) -> dict[str, str]:
    """The request's headers by lower-case name. A signed or identity header
    that repeats, or isn't ASCII, makes the request malformed."""
    out: dict[str, str] = {}
    for raw_name, raw_value in scope.get("headers") or []:
        name = raw_name.decode("latin-1").lower()
        value = raw_value.decode("latin-1")
        if name in _SIGNED_HEADERS:
            if name in out or not value.isascii():
                raise _Refusal(401, UNAUTHORIZED, "malformed")
        out.setdefault(name, value)
    return out


def _target(scope) -> str:
    raw_path = scope.get("raw_path")
    path = raw_path.decode("latin-1") if raw_path else scope.get("path", "")
    query = (scope.get("query_string") or b"").decode("latin-1")
    return f"{path}?{query}" if query else path


def _query_values(scope, name: str) -> list[str]:
    query = (scope.get("query_string") or b"").decode("latin-1")
    return [value for key, value in parse_qsl(query, keep_blank_values=True) if key == name]


def _json_object(body: bytes) -> Optional[dict]:
    if not body:
        return None
    try:
        parsed = json.loads(body)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def route_template(scope) -> str:
    """The matched route's path template (a bounded label, the one the request
    metrics use), never the raw path."""
    try:
        return get_route_name(HTTPConnection(scope), False) or _UNMATCHED
    except Exception:
        return _UNMATCHED


async def _read_body(receive):
    """The whole body, and a receive that replays it once before handing over
    to the server's (so a route still sees the client disconnect). None when
    the client went away before the body was in."""
    chunks = []
    while True:
        message = await receive()
        if message["type"] == "http.disconnect":
            return None, None
        chunks.append(message.get("body", b""))
        if not message.get("more_body", False):
            break
    body = b"".join(chunks)
    replayed = False

    async def replay():
        nonlocal replayed
        if not replayed:
            replayed = True
            return {"type": "http.request", "body": body, "more_body": False}
        return await receive()

    return body, replay


async def _refuse(scope, send, status: int, code: str) -> None:
    body = json.dumps({"code": code}).encode()
    headers = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]
    if scope["type"] == "websocket":
        if "websocket.http.response" in (scope.get("extensions") or {}):
            await send({"type": "websocket.http.response.start", "status": status, "headers": headers})
            await send({"type": "websocket.http.response.body", "body": body})
        else:
            await send({"type": "websocket.close", "code": 1008})
        return
    await send({"type": "http.response.start", "status": status, "headers": headers + [(b"connection", b"close")]})
    await send({"type": "http.response.body", "body": body})


class ServiceAuthMiddleware:
    """Pure ASGI: verifies the signature before any route runs and leaves the
    identity in scope["state"][STATE_KEY] for require_customer and friends."""

    def __init__(self, app, settings: Settings, nonces: Optional[NonceStore] = None, clock=time.time):
        self.app = app
        self.settings = settings
        self.nonces = nonces or NonceStore(clock=clock)
        self._clock = clock
        self._warned: dict[tuple[str, str], float] = {}
        self._warn_lock = threading.Lock()

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket") or scope.get("path") in EXEMPT_PATHS:
            return await self.app(scope, receive, send)
        body = b""
        if scope["type"] == "http":
            body, receive = await _read_body(receive)
            if body is None:
                return
        try:
            identity = self._identity(scope, body)
            self._check_customer(scope, body, identity)
        except _Refusal as refusal:
            self._note(scope, refusal.reason, logging.WARNING, "Refused a request to %s (%s)")
            count("service_auth_rejected_total", result=refusal.reason)
            return await _refuse(scope, send, refusal.status, refusal.code)
        scope.setdefault("state", {})[STATE_KEY] = identity
        return await self.app(scope, receive, send)

    def _identity(self, scope, body: bytes) -> ServiceIdentity:
        headers = _headers(scope)
        if self.settings.key is None:
            if self.settings.production:
                raise _Refusal(503, NOT_CONFIGURED, "not_configured")
            return self._asserted(scope, headers, body, scope_header=True)
        if not any(name in headers for name in _SIGNATURE_HEADERS):
            if self.settings.mode != REPORT:
                raise _Refusal(401, UNAUTHORIZED, "unsigned")
            count("service_auth_unsigned_total", operation=route_template(scope))
            self._note(scope, "unsigned", logging.WARNING, "Let an unsigned request to %s through (%s, report mode)")
            return self._asserted(scope, headers, body, scope_header=False)
        return self._verified(scope, headers, body)

    def _verified(self, scope, headers: dict, body: bytes) -> ServiceIdentity:
        timestamp, nonce, given = (headers.get(name) for name in _SIGNATURE_HEADERS)
        if (not timestamp or not _TIMESTAMP.match(timestamp) or not nonce or not _NONCE.match(nonce)
                or not given or not _SIGNATURE.match(given)):
            raise _Refusal(401, UNAUTHORIZED, "malformed")
        if abs(self._clock() - int(timestamp)) > SKEW_SEC:
            raise _Refusal(401, UNAUTHORIZED, "stale")
        customer = headers.get(CUSTOMER_HEADER, "")
        client_app = headers.get(CLIENT_APP_HEADER, "")
        runner = headers.get(RUNNER_HEADER, "")
        service_scope = headers.get(SCOPE_HEADER)
        method = scope.get("method", "GET") if scope["type"] == "http" else "GET"
        message = canonical(method, _target(scope), timestamp, nonce, customer, client_app, runner,
                            body_digest(body), service_scope)
        if not hmac.compare_digest(signature(self.settings.key, message), given):
            raise _Refusal(401, UNAUTHORIZED, "bad_signature")
        if not self.nonces.first_use(nonce, int(timestamp)):
            raise _Refusal(401, UNAUTHORIZED, "replayed")
        return ServiceIdentity(customer, client_app, runner, service_scope or "", signed=True)

    @staticmethod
    def _asserted(scope, headers: dict, body: bytes, *, scope_header: bool) -> ServiceIdentity:
        parsed = _json_object(body) or {}

        def claimed(header: str, field: str) -> str:
            if headers.get(header):
                return headers[header]
            if isinstance(parsed.get(field), str):
                return parsed[field]
            values = _query_values(scope, field)
            return values[0] if values else ""

        return ServiceIdentity(claimed(CUSTOMER_HEADER, "customer_id"), headers.get(CLIENT_APP_HEADER, ""),
                               claimed(RUNNER_HEADER, "runner_id"),
                               headers.get(SCOPE_HEADER, "") if scope_header else "", signed=False)

    @staticmethod
    def _check_customer(scope, body: bytes, identity: ServiceIdentity) -> None:
        claims = _query_values(scope, "customer_id")
        parsed = _json_object(body)
        if parsed is not None and parsed.get("customer_id") is not None:
            claims.append(parsed["customer_id"])
        for claim in claims:
            if not identity.customer_id or claim != identity.customer_id:
                raise _Refusal(403, CUSTOMER_MISMATCH, "customer_mismatch")

    def _note(self, scope, reason: str, level: int, message: str) -> None:
        """Logs once per route and reason a minute, so a flood can't fill the log."""
        route = route_template(scope)
        now = self._clock()
        with self._warn_lock:
            last = self._warned.get((route, reason))
            if last is not None and now - last < _WARN_EVERY_SEC:
                return
            self._warned[(route, reason)] = now
        logger.log(level, message, route, reason)


def identity(request) -> Optional[ServiceIdentity]:
    found = (request.scope.get("state") or {}).get(STATE_KEY)
    return found if isinstance(found, ServiceIdentity) else None


def unsigned_without_customer(request) -> bool:
    """True for a request let through unsigned (report mode, a keyless development
    engine) that names no customer: a caller from before service auth, served as
    then. Never true on an engine that has a key and enforces it."""
    found = identity(request)
    return found is not None and not found.signed and not found.customer_id


def _refused(status: int, code: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code})


def require_customer(request, claimed: Optional[str] = None) -> str:
    """The customer the request was signed for; a customer the body or query
    names must be that one. An unsigned caller that names no customer of its own
    (unsigned_without_customer) is taken at its word, as before service auth."""
    found = identity(request)
    customer = found.customer_id if found else ""
    if claimed is not None and unsigned_without_customer(request):
        return claimed
    if not customer:
        raise _refused(403, CUSTOMER_REQUIRED)
    if claimed is not None and claimed != customer:
        raise _refused(403, CUSTOMER_MISMATCH)
    return customer


def claimed_customer(request, claimed: Optional[str]) -> Optional[str]:
    """For a route whose customer is optional: none stays none, any other must be the signed one."""
    return None if claimed is None else require_customer(request, claimed)


def require_runner(request, claimed: Optional[str] = None) -> str:
    """The runner the request was signed for (a Mac's coding runner); a runner
    the body or query names must be that one."""
    found = identity(request)
    runner = found.runner_id if found else ""
    if not runner:
        raise _refused(403, RUNNER_MISMATCH)
    if claimed is not None and claimed != runner:
        raise _refused(403, RUNNER_MISMATCH)
    return runner


def require_admin(request) -> None:
    found = identity(request)
    if found is None or found.scope != ADMIN_SCOPE:
        raise _refused(403, SCOPE_REQUIRED)


def install(app: FastAPI, settings: Optional[Settings] = None, *, nonces: Optional[NonceStore] = None,
            clock=time.time) -> Settings:
    """Puts the check in front of every route of [app]."""
    settings = settings or settings_from_env()
    if settings.key is None and settings.production:
        logger.error("%s is not set: this production engine refuses every request but /health and /metrics", KEY_ENV)
    elif settings.key is None:
        logger.warning("%s is not set: requests are not authenticated (local development only)", KEY_ENV)
    elif settings.mode == REPORT:
        logger.warning("%s=report: unsigned requests are let through and counted", MODE_ENV)
    app.add_middleware(ServiceAuthMiddleware, settings=settings, nonces=nonces, clock=clock)
    return settings
