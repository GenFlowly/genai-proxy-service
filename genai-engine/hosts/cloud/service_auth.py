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
than 300 s from this clock, a nonce already seen within its window; the
signature headers and the time are checked before any of the body is read.
Refused with 413 {"code": "SERVICE_BODY_TOO_LARGE"}: a body over
ENGINE_MAX_BODY_BYTES, by its Content-Length or as it streams in. Refused
with 403 {"code": "SERVICE_CUSTOMER_MISMATCH"}: a customer_id in the JSON body
or the query that is not the signed X-Customer-Id. Every refusal also names
its code in X-Service-Auth-Refused. /health and /metrics are exempt.

ENGINE_SERVICE_AUTH: enforce (default); report lets an unsigned request
through, logged, counted and reminded of with an ERROR every 10 minutes, for
a rollout, until ENGINE_SERVICE_AUTH_REPORT_UNTIL and then enforces (without
that instant it enforces from the start); off trusts the headers and body it
is sent, without a key, and only outside production (local development). Any
other engine without a key, and off in production, answers every request 503
{"code": "SERVICE_AUTH_NOT_CONFIGURED"}. The gauge service_auth_report_mode
reads 1 while report mode lets unsigned requests through.

ENGINE_SERVICE_KEY_PREVIOUS, for a key rotation's rollout: a signature under
it is accepted too, until ENGINE_SERVICE_KEY_PREVIOUS_UNTIL. The engine never
signs; the proxy signs with ENGINE_SERVICE_KEY alone.

Both instants are ISO 8601, a date (its 00:00 UTC) or a date and time (UTC
unless it names an offset), at most 7 days after the engine starts; any other
value is not used.

The hop rides Fly's private network (flycast over the WireGuard-encrypted
6PN), which is its transport protection; the signature is what authenticates
it.
"""
import datetime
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

from fastapi import FastAPI, HTTPException, Request
from prometheus_fastapi_instrumentator.routing import get_route_name
from starlette.requests import HTTPConnection

from encoding_library.observability import count, gauge

logger = logging.getLogger(__name__)

KEY_ENV = "ENGINE_SERVICE_KEY"
MODE_ENV = "ENGINE_SERVICE_AUTH"
MAX_BODY_ENV = "ENGINE_MAX_BODY_BYTES"
REPORT_UNTIL_ENV = "ENGINE_SERVICE_AUTH_REPORT_UNTIL"
PREVIOUS_KEY_ENV = "ENGINE_SERVICE_KEY_PREVIOUS"
PREVIOUS_UNTIL_ENV = "ENGINE_SERVICE_KEY_PREVIOUS_UNTIL"
REPORT_MODE_GAUGE = "service_auth_report_mode"
ENFORCE = "enforce"
REPORT = "report"
OFF = "off"
MIN_KEY_LENGTH = 32
# The largest request the proxy sends is a Mac's vector push: 200 rows of up to
# 3072 floats as JSON (about 13 MB), and a long conversation's history.
DEFAULT_MAX_BODY = 32 * 1024 * 1024
SKEW_SEC = 300
MAX_DEADLINE_SEC = 7 * 24 * 3600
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
BODY_TOO_LARGE = "SERVICE_BODY_TOO_LARGE"
REFUSED_HEADER = "x-service-auth-refused"

_NONCE = re.compile(r"^[0-9a-f]{32}$")
_TIMESTAMP = re.compile(r"^[0-9]{1,12}$")
_SIGNATURE = re.compile(r"^v1=[0-9a-f]{64}$")
_WARN_EVERY_SEC = 60.0
_REPORT_REMINDER_SEC = 600.0
_UNMATCHED = "unmatched"


@dataclass(frozen=True)
class ServiceIdentity:
    """Who a request acts for: signed, or (report mode, off) as asserted."""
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
    max_body: int = DEFAULT_MAX_BODY
    report_until: Optional[float] = None
    previous_key: Optional[bytes] = None
    previous_until: Optional[float] = None

    @property
    def configured(self) -> bool:
        """Whether requests can be served: with a key, or off outside production."""
        if self.mode == OFF:
            return not self.production
        return self.key is not None

    def reporting(self, now: float) -> bool:
        """Whether report mode lets unsigned requests through at [now]."""
        return self.mode == REPORT and self.report_until is not None and now < self.report_until

    def previous_key_at(self, now: float) -> Optional[bytes]:
        if self.previous_key is None or self.previous_until is None or now >= self.previous_until:
            return None
        return self.previous_key

    def __repr__(self) -> str:
        return (f"Settings(key={'set' if self.key else 'unset'}, mode={self.mode}, production={self.production}, "
                f"max_body={self.max_body}, report_until={self.report_until}, "
                f"previous_key={'set' if self.previous_key else 'unset'}, previous_until={self.previous_until})")


def _instant(text: str) -> Optional[float]:
    """An ISO 8601 date (its 00:00 UTC) or date and time (UTC unless it names an offset), as unix seconds."""
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
            parsed = datetime.datetime.combine(datetime.date.fromisoformat(text), datetime.time())
        elif "T" in text:
            parsed = datetime.datetime.fromisoformat(text)
        else:
            return None
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    return parsed.timestamp()


def _deadline(env, name: str, now: float) -> Optional[float]:
    """[name]'s instant, if it is one at most MAX_DEADLINE_SEC after [now]; None, logged, for any other value."""
    raw = (env.get(name) or "").strip()
    if not raw:
        return None
    value = _instant(raw)
    if value is None:
        logger.error("%s is not an ISO 8601 date or date and time; it is not used", name)
    elif value > now + MAX_DEADLINE_SEC:
        logger.error("%s is more than 7 days ahead; it is not used", name)
        value = None
    return value


def _key(env, name: str) -> Optional[bytes]:
    raw = (env.get(name) or "").strip()
    if raw and len(raw) < MIN_KEY_LENGTH:
        logger.error("%s is shorter than %d characters and is not used", name, MIN_KEY_LENGTH)
    return raw.encode("utf-8") if len(raw) >= MIN_KEY_LENGTH else None


def settings_from_env(environ=None, now: Optional[float] = None) -> Settings:
    env = os.environ if environ is None else environ
    now = time.time() if now is None else now
    mode = (env.get(MODE_ENV) or ENFORCE).strip().lower()
    if mode not in (ENFORCE, REPORT, OFF):
        logger.warning("%s=%r is not enforce, report or off; enforcing", MODE_ENV, mode)
        mode = ENFORCE
    try:
        max_body = int(env.get(MAX_BODY_ENV) or DEFAULT_MAX_BODY)
    except ValueError:
        logger.warning("%s is not a number; %d bytes", MAX_BODY_ENV, DEFAULT_MAX_BODY)
        max_body = DEFAULT_MAX_BODY
    production = (env.get("APP_ENV") or "development").strip().lower() == "production"
    key = _key(env, KEY_ENV)
    report_until = _deadline(env, REPORT_UNTIL_ENV, now) if mode == REPORT else None
    previous_key = _key(env, PREVIOUS_KEY_ENV)
    previous_until = None
    if previous_key is not None:
        previous_until = _deadline(env, PREVIOUS_UNTIL_ENV, now)
        if previous_key == key:
            previous_key = previous_until = None
        elif previous_until is None:
            logger.error("%s is not used without %s, an instant at most 7 days ahead", PREVIOUS_KEY_ENV,
                         PREVIOUS_UNTIL_ENV)
            previous_key = None
    return Settings(key=key, mode=mode, production=production, max_body=max_body if max_body > 0 else DEFAULT_MAX_BODY,
                    report_until=report_until, previous_key=previous_key, previous_until=previous_until)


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
    refuses rather than forget one early. Per process, so a residual: production
    runs two machines, and a replay that reaches the other one within 300 s is
    not caught there."""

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


async def _read_body(receive, limit: int):
    """The whole body, and a receive that replays it once before handing over
    to the server's (so a route still sees the client disconnect). None when
    the client went away before the body was in. Past [limit] bytes it stops
    reading and refuses."""
    chunks = []
    size = 0
    while True:
        message = await receive()
        if message["type"] == "http.disconnect":
            return None, None
        chunk = message.get("body", b"")
        size += len(chunk)
        if size > limit:
            raise _Refusal(413, BODY_TOO_LARGE, "too_large")
        chunks.append(chunk)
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
    headers = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode()),
               (REFUSED_HEADER.encode(), code.encode())]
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
        self._reminded_at: Optional[float] = None
        self._report_ended = False

    async def __call__(self, scope, receive, send):
        if self.settings.mode == REPORT:
            self._remind_of_report_mode()
        if scope["type"] not in ("http", "websocket") or scope.get("path") in EXEMPT_PATHS:
            return await self.app(scope, receive, send)
        try:
            headers = _headers(scope)
            signed = self._precheck(scope, headers)
            body = b""
            if scope["type"] == "http":
                body, receive = await _read_body(receive, self.settings.max_body)
                if body is None:
                    return
            identity = self._verified(scope, headers, body) if signed else self._unsigned(scope, headers, body)
            self._check_customer(scope, body, identity)
        except _Refusal as refusal:
            self._note(scope, refusal.reason, logging.WARNING, "Refused a request to %s (%s)")
            count("service_auth_rejected_total", result=refusal.reason)
            return await _refuse(scope, send, refusal.status, refusal.code)
        scope.setdefault("state", {})[STATE_KEY] = identity
        return await self.app(scope, receive, send)

    def _precheck(self, scope, headers: dict) -> bool:
        """The checks that need no body: configuration, the signature headers'
        presence and form, the time, the declared length. True for a signed
        request, whose body the signature then covers."""
        if not self.settings.configured:
            raise _Refusal(503, NOT_CONFIGURED, "not_configured")
        declared = headers.get("content-length", "")
        if declared.isdigit() and int(declared) > self.settings.max_body:
            raise _Refusal(413, BODY_TOO_LARGE, "too_large")
        if self.settings.mode == OFF:
            return False
        if not any(name in headers for name in _SIGNATURE_HEADERS):
            if not self.settings.reporting(self._clock()):
                raise _Refusal(401, UNAUTHORIZED, "unsigned")
            return False
        timestamp, nonce, given = (headers.get(name) for name in _SIGNATURE_HEADERS)
        if (not timestamp or not _TIMESTAMP.match(timestamp) or not nonce or not _NONCE.match(nonce)
                or not given or not _SIGNATURE.match(given)):
            raise _Refusal(401, UNAUTHORIZED, "malformed")
        if abs(self._clock() - int(timestamp)) > SKEW_SEC:
            raise _Refusal(401, UNAUTHORIZED, "stale")
        return True

    def _unsigned(self, scope, headers: dict, body: bytes) -> ServiceIdentity:
        if self.settings.mode == OFF:
            return self._asserted(scope, headers, body, scope_header=True)
        count("service_auth_unsigned_total", operation=route_template(scope))
        self._note(scope, "unsigned", logging.WARNING, "Let an unsigned request to %s through (%s, report mode)")
        return self._asserted(scope, headers, body, scope_header=False)

    def _verified(self, scope, headers: dict, body: bytes) -> ServiceIdentity:
        timestamp, nonce, given = (headers.get(name) for name in _SIGNATURE_HEADERS)
        customer = headers.get(CUSTOMER_HEADER, "")
        client_app = headers.get(CLIENT_APP_HEADER, "")
        runner = headers.get(RUNNER_HEADER, "")
        service_scope = headers.get(SCOPE_HEADER)
        method = scope.get("method", "GET") if scope["type"] == "http" else "GET"
        message = canonical(method, _target(scope), timestamp, nonce, customer, client_app, runner,
                            body_digest(body), service_scope)
        if not hmac.compare_digest(signature(self.settings.key, message), given):
            previous = self.settings.previous_key_at(self._clock())
            if previous is None or not hmac.compare_digest(signature(previous, message), given):
                raise _Refusal(401, UNAUTHORIZED, "bad_signature")
            self._note(scope, "previous_key", logging.WARNING, "Verified a request to %s with the previous key (%s)")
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

    def _remind_of_report_mode(self) -> None:
        now = self._clock()
        if not self.settings.reporting(now):
            with self._warn_lock:
                ended, self._report_ended = self._report_ended, True
            if not ended and self.settings.report_until is not None:
                logger.warning("%s=report: report mode ended at %s; enforcing", MODE_ENV,
                               _iso(self.settings.report_until))
            return
        with self._warn_lock:
            if self._reminded_at is not None and now - self._reminded_at < _REPORT_REMINDER_SEC:
                return
            self._reminded_at = now
        logger.error("%s=report until %s: unsigned requests are accepted with the identity they assert; "
                     "set it back to enforce once the proxy signs", MODE_ENV, _iso(self.settings.report_until))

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


def _iso(instant: Optional[float]) -> str:
    if instant is None:
        return "none"
    return datetime.datetime.fromtimestamp(instant, datetime.timezone.utc).isoformat(timespec="seconds")


def identity(request) -> Optional[ServiceIdentity]:
    found = (request.scope.get("state") or {}).get(STATE_KEY)
    return found if isinstance(found, ServiceIdentity) else None


def require_service_identity(request: Request) -> None:
    """For a router's `dependencies`: nothing in it answers on an app that lacks the middleware."""
    if identity(request) is None:
        raise _refused(401, UNAUTHORIZED)


def unsigned_without_customer(request) -> bool:
    """True for a request let through unsigned (report mode, or off outside
    production) that names no customer, which a route serves on the customer
    its body names. Never true on an engine that enforces its key."""
    found = identity(request)
    return found is not None and not found.signed and not found.customer_id


def _refused(status: int, code: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code})


def require_customer(request, claimed: Optional[str] = None) -> str:
    """The customer the request was signed for; a customer the body or query
    names must be that one. An unsigned caller that names no customer of its own
    (unsigned_without_customer) is taken at its word."""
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


def has_admin_scope(request) -> bool:
    found = identity(request)
    return found is not None and found.scope == ADMIN_SCOPE


def require_admin(request) -> None:
    if not has_admin_scope(request):
        raise _refused(403, SCOPE_REQUIRED)


def install(app: FastAPI, settings: Optional[Settings] = None, *, nonces: Optional[NonceStore] = None,
            clock=time.time) -> Settings:
    """Puts the check in front of every route of [app]."""
    settings = settings or settings_from_env(now=clock())
    if settings.mode == REPORT and settings.report_until is None:
        logger.error("%s=report needs %s, an instant at most 7 days ahead: enforcing", MODE_ENV, REPORT_UNTIL_ENV)
    if settings.previous_key is not None and settings.previous_until is not None:
        logger.warning("%s verifies signatures until %s", PREVIOUS_KEY_ENV, _iso(settings.previous_until))
    if settings.mode == OFF and settings.production:
        logger.error("%s=off is refused in production: this engine refuses every request but /health and /metrics",
                     MODE_ENV)
    elif settings.mode == OFF:
        logger.warning("%s=off: requests are not authenticated (local development only)", MODE_ENV)
    elif settings.key is None:
        logger.error("%s is not set: this engine refuses every request but /health and /metrics "
                     "(set %s=off to run without one outside production)", KEY_ENV, MODE_ENV)
    app.add_middleware(ServiceAuthMiddleware, settings=settings, nonces=nonces, clock=clock)
    gauge(REPORT_MODE_GAUGE, lambda: 1.0 if settings.reporting(clock()) else 0.0)
    return settings
