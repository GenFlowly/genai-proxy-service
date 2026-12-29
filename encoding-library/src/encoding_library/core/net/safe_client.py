"""The library's only outbound HTTP client: a vendor adapter's request, sent
straight to that vendor's own host.

A destination here is never chosen by a customer, a document or a model. The
host maps each vendor name to that vendor's base URL once, at construction,
from the literal in the vendor's adapter. What still arrives from outside is a
path segment (a file or batch id the vendor returned earlier) and whatever the
vendor answers, and the request carries a customer's key. DirectTransport
holds every request to the configured host and gives the answer nowhere to
send the key:

  https only
      A base that is not https is refused at construction, and the URL that is
      sent is checked again. A key never travels in plain text.

  the configured host, and nothing else
      A base is a scheme, a host and a port: userinfo, a path, a query or a
      fragment is refused. A vendor outside `bases` is refused. A path is a
      list of plain segments (letters, digits, `.`, `_`, `~`, `-`, `:`): no
      scheme, `//`, `@`, `\\`, `%`, `?`, `#`, whitespace, control character or
      dot segment. The URL built from the two is parsed by the client that
      sends it, and its scheme, host and port must be the base's.

  no redirects
      A 3xx is the response. Following it would replay the key to wherever the
      Location header points.

  no ambient configuration and no state between requests
      Proxies and CA bundles named in the environment are ignored, and so is
      SSLKEYLOGFILE, which has a TLS library write its secrets to a file. TLS
      verification cannot be turned off, and cookies are neither kept nor
      sent: one customer's request leaves nothing for the next.

  bounded time and size
      The timeout is capped. It bounds each network wait, and everything from
      the start of the request to the last byte of the answer: the time is
      looked at with every piece that is sent and whenever bytes arrive,
      whether or not they hold anything of the body. The byte cap holds for the body as it
      arrives and again as it unpacks, so what follows the end of the gzip
      counts too; and WIRE_TIMES of it bound what the socket gives, with the
      headers and the framing. Only one layer of gzip is asked for or read: a
      few bytes of zstd, brotli or nested gzip unpack to any size in one step,
      before a cap can see them.

  transport headers are the client's
      Host, Content-Length, Accept-Encoding and the hop-by-hop headers cannot
      be set by the caller; a header that is not printable ASCII (a line
      break, a control character) is refused.

This module logs nothing, and no exception message holds a header, a body, a
key or a path: errors carry the vendor's name and a stable code. (httpx's own
request line, at INFO on the `httpx` logger, names the URL and the status.)
"""
import re
import threading
import time
import zlib
from dataclasses import dataclass
from typing import Any, Mapping, Optional
from urllib.parse import urlsplit

from encoding_library.core import metrics
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.net.transport import HttpResponse

ADAPTER = "direct_transport"
DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024 * 1024
DEFAULT_MAX_TIMEOUT = 300.0
# What the socket may give for one answer: this many times the cap of its body, and the headers' part.
WIRE_TIMES = 2
WIRE_SPARE_BYTES = 1024 * 1024
HTTPS_PORT = 443
ALLOWED_METHODS = frozenset({"GET", "POST", "DELETE"})

RESERVED_HEADERS = frozenset({
    "host", "content-length", "transfer-encoding", "connection", "keep-alive", "proxy-authenticate",
    "proxy-authorization", "te", "trailer", "upgrade", "expect", "accept-encoding",
})
ACCEPT_ENCODING = "gzip"
READABLE_ENCODINGS = frozenset({"", "identity", ACCEPT_ENCODING})

_PATH = re.compile(r"(?:/[A-Za-z0-9._~:-]+)+")
_DOT_SEGMENTS = frozenset({".", ".."})
_HOST = re.compile(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*")
_HEADER_NAME = re.compile(r"[A-Za-z0-9!#$%&'*+.^_`|~-]+")
_HEADER_VALUE = re.compile(r"[\x20-\x7e]*")
_BLANK_OR_CONTROL = re.compile(r"[\x00-\x20\x7f]")


class UnsafeRequest(EmbeddingError, ValueError):
    """A request or a base URL refused before anything left the process.
    `reason` is a stable word; the message never holds the URL, a header or a
    path."""

    def __init__(self, reason: str, vendor: str = ""):
        EmbeddingError.__init__(self, "unsafe_request", f"{vendor}: {reason}" if vendor else reason)
        self.reason = reason


class _TooLarge(Exception):
    pass


class _TooSlow(Exception):
    pass


class _Unreadable(Exception):
    pass


class Budget(threading.local):
    """What the request this thread is making may still receive. A request opens
    its connection and reads its answer on the thread that makes it; a thread
    that makes none has nothing to spend."""

    def __init__(self, clock):
        self._clock = clock
        self._until = float("-inf")
        self._bytes = 0

    def start(self, seconds: float, size: int) -> None:
        self._until = self._clock() + seconds
        self._bytes = size

    def wait(self, timeout: Optional[float] = None) -> float:
        """The time the next wait may take."""
        left = self._until - self._clock()
        if left <= 0:
            raise _TooSlow()
        return left if timeout is None else min(timeout, left)

    def received(self, size: int) -> None:
        self._bytes -= size
        if self._bytes < 0:
            raise _TooLarge()


@dataclass(frozen=True)
class _Origin:
    host: str
    port: int

    @property
    def base(self) -> str:
        return f"https://{self.host}" if self.port == HTTPS_PORT else f"https://{self.host}:{self.port}"


def _origin(vendor: str, base: str) -> _Origin:
    if not isinstance(base, str) or _BLANK_OR_CONTROL.search(base) or "\\" in base:
        raise UnsafeRequest("base_malformed", vendor)
    try:
        parts = urlsplit(base)
        port = parts.port
    except ValueError:
        raise UnsafeRequest("base_malformed", vendor) from None
    if parts.scheme != "https":
        raise UnsafeRequest("base_not_https", vendor)
    if "@" in parts.netloc or parts.username is not None or parts.password is not None:
        raise UnsafeRequest("base_has_userinfo", vendor)
    if parts.query or "?" in base:
        raise UnsafeRequest("base_has_query", vendor)
    if parts.fragment or "#" in base:
        raise UnsafeRequest("base_has_fragment", vendor)
    if parts.path not in ("", "/"):
        raise UnsafeRequest("base_has_path", vendor)
    host = (parts.hostname or "").lower()
    if not _HOST.fullmatch(host):
        raise UnsafeRequest("base_host", vendor)
    if port is not None and not 0 < port < 65536:
        raise UnsafeRequest("base_malformed", vendor)
    return _Origin(host, port or HTTPS_PORT)


def checked_path(path: str) -> str:
    if not isinstance(path, str) or not _PATH.fullmatch(path) or not _DOT_SEGMENTS.isdisjoint(path.split("/")):
        raise UnsafeRequest("path")
    return path


def checked_headers(headers: Optional[Mapping[str, str]]) -> dict[str, str]:
    clean: dict[str, str] = {}
    for name, value in (headers or {}).items():
        if not isinstance(name, str) or not isinstance(value, str) or not _HEADER_NAME.fullmatch(name):
            raise UnsafeRequest("header")
        if name.lower() in RESERVED_HEADERS or not _HEADER_VALUE.fullmatch(value):
            raise UnsafeRequest("header")
        clean[name] = value
    return clean


def _no_cookies():
    """A cookie jar that accepts and returns nothing."""
    from http.cookiejar import CookieJar, DefaultCookiePolicy

    return CookieJar(policy=DefaultCookiePolicy(allowed_domains=()))


class DirectTransport:
    """core.net.transport.Transport to each vendor's own host. `bases` maps a
    vendor name to its base URL (`https://host[:port]`). The key is the
    caller's to send: nothing is added to a request."""

    injects_key = False

    def __init__(self, bases: Mapping[str, str], *, max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
                 max_timeout: float = DEFAULT_MAX_TIMEOUT, _transport=None, _backend=None, _clock=time.monotonic):
        if max_response_bytes <= 0 or not max_timeout > 0:
            raise ValueError("max_response_bytes and max_timeout must be positive")
        self._origins = {vendor: _origin(vendor, base) for vendor, base in bases.items()}
        self._max_response_bytes = int(max_response_bytes)
        self._max_timeout = float(max_timeout)
        self._transport = _transport
        self._backend = _backend
        self._budget = Budget(_clock)
        self._http = None
        self._lock = threading.Lock()

    def _client(self):
        if self._http is None:
            with self._lock:
                if self._http is None:
                    import httpx

                    from encoding_library.core.net._wire import Wire

                    self._http = httpx.Client(transport=self._transport or Wire(self._budget, self._backend),
                                              trust_env=False, follow_redirects=False, cookies=_no_cookies(),
                                              headers={"Accept-Encoding": ACCEPT_ENCODING}, timeout=self._max_timeout)
        return self._http

    def close(self) -> None:
        with self._lock:
            client, self._http = self._http, None
        if client is not None:
            client.close()

    def _url(self, vendor: str, path: str):
        import httpx

        origin = self._origins.get(vendor) if isinstance(vendor, str) else None
        if origin is None:
            raise UnsafeRequest("unknown_vendor")
        try:
            url = httpx.URL(origin.base + checked_path(path))
        except httpx.InvalidURL:
            raise UnsafeRequest("path", vendor) from None
        port = url.port or HTTPS_PORT
        if url.scheme != "https" or url.host != origin.host or port != origin.port or url.userinfo:
            raise UnsafeRequest("destination", vendor)
        if url.query or url.fragment:
            raise UnsafeRequest("destination", vendor)
        return url

    def _timeout(self, timeout: float) -> float:
        try:
            wanted = float(timeout)
        except (TypeError, ValueError):
            return self._max_timeout
        return wanted if 0 < wanted <= self._max_timeout else self._max_timeout

    def _body(self, response) -> bytes:
        """The body, unpacked. The time and both sizes are looked at with every
        piece that arrives, whatever it unpacks to."""
        import httpx

        encoding = response.headers.get("content-encoding", "").strip().lower()
        if encoding not in READABLE_ENCODINGS:
            raise _Unreadable()
        packed = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == ACCEPT_ENCODING else None
        body, received = bytearray(), 0
        for piece in response.stream:
            self._budget.wait()
            received += len(piece)
            if received > self._max_response_bytes:
                raise _TooLarge()
            if packed is None:
                body += piece
                continue
            while piece and not packed.eof:
                try:
                    body += packed.decompress(piece, self._max_response_bytes + 1 - len(body))
                except zlib.error:
                    raise httpx.DecodingError("") from None
                if len(body) > self._max_response_bytes:
                    raise _TooLarge()
                piece = packed.unconsumed_tail
        return bytes(body)

    def request(self, vendor: str, method: str, path: str, *, headers: Optional[Mapping[str, str]] = None,
                json: Any = None, files: Optional[Mapping[str, tuple]] = None,
                data: Optional[Mapping[str, str]] = None, timeout: float = 60.0) -> HttpResponse:
        import httpx

        try:
            url = self._url(vendor, path)
            verb = method.upper() if isinstance(method, str) else ""
            if verb not in ALLOWED_METHODS:
                raise UnsafeRequest("method", vendor)
            sent = checked_headers(headers)
            body: dict = {}
            if json is not None:
                if files is not None or data is not None:
                    raise UnsafeRequest("body", vendor)
                body["json"] = json
            if files is not None:
                body["files"] = dict(files)
            if data is not None:
                body["data"] = dict(data)
        except UnsafeRequest as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, code=e.code)
            raise
        limit = self._timeout(timeout)
        self._budget.start(limit, WIRE_TIMES * self._max_response_bytes + WIRE_SPARE_BYTES)
        try:
            with self._client().stream(verb, url, headers=sent, timeout=limit, follow_redirects=False,
                                       **body) as response:
                content = self._body(response)
                status, answered = response.status_code, dict(response.headers)
        except _TooLarge:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, vendor=vendor, code="response_too_large")
            raise EmbeddingError("response_too_large", f"{vendor}: the response is over the size limit") from None
        except _Unreadable:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, vendor=vendor, code="bad_response")
            raise EmbeddingError("bad_response", f"{vendor}: an encoding that was not asked for") from None
        except (_TooSlow, httpx.HTTPError, httpx.InvalidURL, httpx.StreamError, OSError) as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, vendor=vendor, code="unavailable")
            raise EmbeddingError("unavailable", f"{vendor}: {type(e).__name__.lstrip('_')}", retriable=True) from None
        metrics.count(metrics.ADAPTER_CALLS, adapter=ADAPTER, vendor=vendor)
        return HttpResponse(status, content, answered)
