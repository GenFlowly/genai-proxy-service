"""An outbound HTTP client hardened for user-configured destinations.

Ordinary HTTP clients are built to reach whatever you point them at. A tool
defined by a customer points somewhere WE did not choose, from a process that
sits inside our network, so the defaults are wrong in specific ways. This
module says no to each of them:

  https only
      A plaintext destination would put the customer's own API key on the wire.

  public addresses only
      Every address the hostname resolves to is checked before the request.
      Loopback, private, link-local, unique-local, reserved and multicast
      ranges are refused, and so is every special-purpose block in
      _DENIED_NETWORKS (CGNAT, benchmarking, NAT64, IPv4-mapped, the
      documentation ranges), spelled out because Python 3.11's ipaddress
      predates the 2024 IANA table. Names under _INTERNAL_SUFFIXES (.internal,
      .local, .flycast, ...) and single-label names are refused before they
      are resolved; a public name on a shared host such as *.fly.dev is
      judged by its addresses like any other. This is what stops a tool from reaching cloud instance
      metadata (169.254.169.254), a sidecar, or anything else on the private
      network this process can see.

  the checked address is the one connected to
      request() and pinned_transport() connect only to the addresses the
      check approved, for the host it approved them for, while TLS still
      verifies the certificate against the hostname. A DNS answer that changes
      between the check and the connection (rebinding) is never used.

  no redirects
      A 302 is an attacker-controlled destination that would otherwise bypass
      every check above, and it would replay the customer's credential to
      wherever it pointed. Redirects are surfaced to the model as the response.

  bounded time and size
      A slow or enormous response would otherwise occupy a worker and blow out
      the model's context. Both are capped.

  no caller-controlled transport headers
      Host, Content-Length, the hop-by-hop headers and those our own services
      and their host go by are never a tool's to set.

SAFE_CLIENT_DENIED_HOST_SUFFIXES (comma-separated) adds suffixes to the
refused names; it cannot remove any.
"""
import asyncio
import base64
import contextlib
import html
import ipaddress
import json
import logging
import os
import re
import socket
import time
import weakref
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Callable
from urllib.parse import quote, quote_plus, urlsplit, urlunsplit

from graph_tools.messages import CodedMessage

logger = logging.getLogger(__name__)

# At INFO these write every request's whole URL, and a tool's or a connector's can hold a secret.
for _name in ("httpx", "httpx2"):
    logging.getLogger(_name).setLevel(logging.WARNING)

_DENIED_NETWORKS = tuple(ipaddress.ip_network(block) for block in (
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.31.196.0/24",
    "192.52.193.0/24",
    "192.88.99.0/24",
    "192.168.0.0/16",
    "192.175.48.0/24",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4",
    "255.255.255.255/32",
    "::/128",
    "::1/128",
    "::/96",
    "::ffff:0:0/96",
    "64:ff9b::/96",
    "64:ff9b:1::/48",
    "100::/64",
    "2001::/23",
    "2001:db8::/32",
    "2002::/16",
    "3fff::/20",
    "5f00::/16",
    "fc00::/7",
    "fe80::/10",
    "fec0::/10",
    "ff00::/8",
))

_INTERNAL_SUFFIXES = (
    ".internal",
    ".local",
    ".localhost",
    ".localdomain",
    ".home.arpa",
    ".flycast",
)


def _denied_suffixes() -> tuple[str, ...]:
    extra = os.getenv("SAFE_CLIENT_DENIED_HOST_SUFFIXES") or ""
    added = tuple("." + s.strip().lower().lstrip(".") for s in extra.split(",") if s.strip())
    return _INTERNAL_SUFFIXES + added


def is_internal_name(host: str) -> bool:
    """A name that only means something inside a private network: a single
    label (search-domain lookups) or one under a reserved/internal suffix."""
    name = (host or "").strip().lower().rstrip(".")
    if not name:
        return True
    try:
        ipaddress.ip_address(name.strip("[]"))
        return False
    except ValueError:
        pass
    if "." not in name:
        return True
    dotted = "." + name
    return any(dotted.endswith(suffix) for suffix in _denied_suffixes())

ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE"})

DEFAULT_TIMEOUT_SECONDS = 20.0
DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024

# Headers no request of a tool or connector carries. Some belong to the connection.
# By x-service-*, x-engine-* and x-genflowly-* our own services know a call from
# another one of ours, so none may leave here in a customer's name; the first two are
# listed one by one, as a provider may have an X-Service-Token. By fly-* the edge in
# front of our apps picks the machine and names the caller's address.
_RESERVED_HEADERS = frozenset({
    "host", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "trailer", "upgrade", "expect",
    "proxy-authenticate", "proxy-authorization",
    "x-service-timestamp", "x-service-nonce", "x-service-scope", "x-service-signature",
    "x-engine-auth", "x-engine-partition", "x-engine-origin", "x-engine-nonce", "x-engine-time", "x-engine-run-id",
    "x-engine-key-slot", "x-engine-calls-signed",
})
_RESERVED_HEADER_PREFIXES = ("x-genflowly-", "fly-")

# Headers that tell a proxy on the way where a request goes or who sends it, so that
# they could lead one with a key in it past the address the key is for. Some may be a
# provider's own (its X-Customer-Id), so a connector saved with one keeps it until
# every key is held to its addresses (keys.render_headers).
_ROUTING_HEADERS = frozenset({
    "cookie", "forwarded", "via", "x-real-ip", "x-customer-id", "x-client-app", "x-runner-id", "x-identity",
})
_ROUTING_HEADER_PREFIXES = ("proxy-", "x-forwarded-", "x-service-", "x-engine-")
# The proxy refuses both kinds on save (CustomerToolValidator); tests/fixtures/tool_headers.json has the cases.


class UnsafeRequestError(CodedMessage, ValueError):
    """The request was refused before anything left the process. str(e) is a
    user-readable sentence, and `code` and `params` name it for the apps
    (graph_tools/messages.py)."""


class ResponseTooLargeError(ValueError):
    """The response exceeded the byte cap and was abandoned."""


@dataclass
class HttpResponse:
    status_code: int
    headers: dict
    text: str
    truncated: bool = False

    @property
    def ok(self) -> bool:
        return 200 <= self.status_code < 300


def _is_public_address(ip: str) -> bool:
    try:
        address = ipaddress.ip_address(ip)
    except ValueError:
        return False
    # is_global is the closest single predicate, but it is permissive about
    # some reserved space, so the specific rejections are spelled out too.
    if (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_multicast
        or address.is_reserved
        or address.is_unspecified
    ):
        return False
    if any(address in network for network in _DENIED_NETWORKS if network.version == address.version):
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.scope_id:
        return False
    return True


def resolve_public_addresses(host: str, port: int) -> list[str]:
    """Every address `host` resolves to, if they are ALL public.

    All-or-nothing on purpose: a hostname with one public and one private
    record would otherwise be a coin flip at connection time.
    """
    if not host:
        raise UnsafeRequestError("UNSAFE_REQUEST_NO_HOST")
    if is_internal_name(host):
        raise UnsafeRequestError("UNSAFE_REQUEST_HOST_NOT_PUBLIC", host=host)
    # A bare IP literal is checked directly rather than resolved.
    try:
        ipaddress.ip_address(host.strip("[]"))
        candidates = [host.strip("[]")]
    except ValueError:
        try:
            infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
        except socket.gaierror as e:
            raise UnsafeRequestError("UNSAFE_REQUEST_HOST_UNRESOLVED", host=host) from e
        candidates = sorted({info[4][0] for info in infos})

    if not candidates:
        raise UnsafeRequestError("UNSAFE_REQUEST_HOST_NO_ADDRESSES", host=host)
    unsafe = [ip for ip in candidates if not _is_public_address(ip)]
    if unsafe:
        raise UnsafeRequestError("UNSAFE_REQUEST_HOST_NOT_PUBLIC", host=host)
    return candidates


def ascii_host(host) -> str:
    """`host` as it goes on the wire: lower-case, no brackets or trailing dot, an
    internationalized name in its IDNA (punycode) form, which is what httpx hands
    the network backend while urlsplit gives the Unicode one."""
    name = str(host or "").strip().strip("[]").rstrip(".").lower()
    try:
        ipaddress.ip_address(name)
        return name
    except ValueError:
        pass
    if name.isascii():
        return name
    import idna

    try:
        return idna.encode(name, uts46=True).decode("ascii")
    except idna.IDNAError:
        return name.encode("idna").decode("ascii")


@dataclass(frozen=True)
class Destination:
    """A URL's host and port, and the public addresses it was approved at."""

    host: str
    port: int
    addresses: tuple[str, ...]


def validated_destination(url: str) -> Destination:
    """Check scheme and host reachability; the addresses are the ones a
    connection to this URL may use (see pinned_transport)."""
    parts = urlsplit(url)
    if not parts.scheme:
        raise UnsafeRequestError("UNSAFE_REQUEST_NO_SCHEME")
    if parts.scheme != "https":
        raise UnsafeRequestError("UNSAFE_REQUEST_NOT_HTTPS", scheme=parts.scheme)
    if not parts.hostname:
        raise UnsafeRequestError("UNSAFE_REQUEST_URL_NO_HOST")
    port = parts.port or 443
    addresses = resolve_public_addresses(parts.hostname, port)
    return Destination(parts.hostname, port, tuple(addresses))


def validate_url(url: str) -> tuple[str, int]:
    """Check scheme and host reachability. Returns (host, port)."""
    destination = validated_destination(url)
    return destination.host, destination.port


# Whoever names a host chooses how slowly its DNS answers, so the lookups have threads of their own, and one customer
# holds at most LOOKUPS_PER_CUSTOMER of them. A lookup can't be stopped: it keeps its thread until the name is answered.
_LOOKUPS = ThreadPoolExecutor(max_workers=8, thread_name_prefix="resolve-address")
LOOKUPS_PER_CUSTOMER = 2
_LOOKUP_SECONDS = 10.0
_lookup_slots: "weakref.WeakValueDictionary[tuple[asyncio.AbstractEventLoop, str], asyncio.Semaphore]" = weakref.WeakValueDictionary()
_looking_up: set[asyncio.Task] = set()


def _looked_up(task: asyncio.Task) -> None:
    _looking_up.discard(task)
    if not task.cancelled():
        task.exception()  # nobody else reads it when the lookup was given up


async def beside_the_loop(check: Callable, url: str, *args, customer_id: str | None):
    """`check(url, *args)`, one of the checks above or a call that makes one, without stopping the event loop while
    the name is looked up. A name that isn't found in time is refused, and so, with a code of its own, is one that no
    thread was free for. `customer_id` is who chose the address; None for one of ours."""
    loop = asyncio.get_running_loop()
    slot = contextlib.nullcontext()
    if customer_id is not None:
        slot = _lookup_slots.get((loop, customer_id))
        if slot is None:
            slot = _lookup_slots[(loop, customer_id)] = asyncio.Semaphore(LOOKUPS_PER_CUSTOMER)
    begun: list[float] = []
    given_up = False

    def look_up():
        if given_up:
            return None
        begun.append(time.monotonic())
        return check(url, *args)

    async def in_a_slot():
        async with slot:
            return await loop.run_in_executor(_LOOKUPS, look_up)

    task = asyncio.create_task(in_a_slot())
    _looking_up.add(task)
    task.add_done_callback(_looked_up)
    try:
        done, _ = await asyncio.wait({task}, timeout=_LOOKUP_SECONDS)
        if not done and begun:
            done, _ = await asyncio.wait({task}, timeout=max(0.0, begun[0] + _LOOKUP_SECONDS - time.monotonic()))
    finally:
        given_up = True
    if done:
        return task.result()
    if not begun:
        raise UnsafeRequestError("UNSAFE_REQUEST_LOOKUPS_BUSY")
    raise UnsafeRequestError("UNSAFE_REQUEST_HOST_UNRESOLVED", host=urlsplit(url).hostname or "")


class _PinnedBackend:
    """An httpcore network backend that opens TCP only to `destination`'s
    approved addresses, and only for its host. Everything else about the
    connection (TLS, SNI and certificate checks against the hostname) is the
    wrapped backend's."""

    def __init__(self, inner, destination: Destination):
        self._inner = inner
        self._destination = destination

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        if ascii_host(host) != ascii_host(self._destination.host) or int(port) != self._destination.port:
            raise UnsafeRequestError("UNSAFE_REQUEST_HOST_NOT_PUBLIC", host=host)
        last_error: Exception | None = None
        for address in self._destination.addresses:
            if not _is_public_address(address):
                raise UnsafeRequestError("UNSAFE_REQUEST_HOST_NOT_PUBLIC", host=host)
            try:
                return await self._inner.connect_tcp(
                    address, port, timeout=timeout, local_address=local_address, socket_options=socket_options,
                )
            except Exception as e:  # each approved address is tried before giving up
                last_error = e
        if last_error is not None:
            raise last_error
        raise UnsafeRequestError("UNSAFE_REQUEST_HOST_NO_ADDRESSES", host=host)

    async def connect_unix_socket(self, path, timeout=None, socket_options=None):
        raise UnsafeRequestError("UNSAFE_REQUEST_NO_HOST")

    async def sleep(self, seconds):
        await self._inner.sleep(seconds)


def pinned_transport(http_module, destination: Destination):
    """An AsyncHTTPTransport of `http_module` (httpx, or httpx2 for the MCP SDK)
    whose connections go only to `destination`'s approved addresses. Raises
    rather than return an unpinned transport if the module's internals moved."""
    transport = http_module.AsyncHTTPTransport(retries=0)
    pool = getattr(transport, "_pool", None)
    if pool is None or not hasattr(pool, "_network_backend"):
        raise RuntimeError("cannot pin the connection: the HTTP transport has no network backend to wrap")
    pool._network_backend = _PinnedBackend(pool._network_backend, destination)
    return transport


# What JSON writers put as \uXXXX so that a page can hold it: Go and PHP, Gson, .NET.
_JSON_FOR_A_PAGE = ("&<>", "&<>='", "&<>\"'+")
# How HTML writers differ from html.escape: Go, PHP, .NET, Handlebars, Mustache.
_HTML_WRITERS = (
    {"&quot;": "&#34;", "&#x27;": "&#39;", "+": "&#43;"}, {"&#x27;": "&#039;"}, {"+": "&#x2B;"},
    {"=": "&#x3D;", "`": "&#x60;"}, {"=": "&#x3D;", "`": "&#x60;", "/": "&#x2F;"},
)


def _for_a_page(text: str, characters: str, digits: str) -> str:
    """`text`, the inside of a JSON string, with `characters` as \\uXXXX too."""
    for character in characters:
        text = text.replace('\\"' if character == '"' else character, f"\\u{ord(character):04{digits}}")
    return text


def _spellings(value: str) -> set[str]:
    """`value` as it is, and as a URL (or one inside another), JSON and HTML write it."""
    quoted = {quote_plus(value, errors="replace"), *(quote(value, safe=safe, errors="replace") for safe in ("", "/", "!'()*", ";,/?:@&=+$#!'()*"))}
    quoted |= {quote(once, safe="") for once in quoted}
    quoted |= {re.sub("%[0-9A-F]{2}", lambda escape: escape.group().lower(), form) for form in quoted}
    escaped = {json.dumps(value)[1:-1], json.dumps(value, ensure_ascii=False)[1:-1]}
    escaped |= {_for_a_page(form, characters, digits) for form in escaped for characters in _JSON_FOR_A_PAGE for digits in "xX"}
    escaped |= {form.replace("/", "\\/") for form in escaped}
    page = {html.escape(value), html.escape(value, quote=False)}
    for writer in _HTML_WRITERS:
        form = html.escape(value)
        for character, reference in writer.items():
            form = form.replace(character, reference)
        page.add(form)
    return {value, *quoted, *escaped, *page}


def _base64_cores(value: str) -> set[str]:
    """What base64 makes of `value` whatever stands before and after it ("Bearer <value>", "user:<value>"):
    one text for each place it can start in a group of three bytes, without the characters its
    neighbours have a part in, in both alphabets."""
    raw = value.encode("utf-8", "replace")
    cores = set()
    for before, skipped in ((0, 0), (1, 2), (2, 3)):
        encoded = base64.b64encode(b"\0" * before + raw).decode("ascii")
        shared = (0, 3, 2)[(before + len(raw)) % 3]
        cores.add(encoded[skipped:len(encoded) - shared])
    return cores | {core.replace("+", "-").replace("/", "_") for core in cores}


def _needles(secrets) -> list[str]:
    """Every text that would show one of `secrets`, the longest first. A value of several words
    ("Bearer sk-...") also counts by its long words. Values under 6 characters are left out, as
    replacing them would take the text apart."""
    values = {value.strip().rstrip("=") for value in secrets or [] if isinstance(value, str)}
    values |= {word for value in values for word in value.split() if len(word) >= 16}
    parts = {part for value in values if len(value) >= 6 for part in (value, *_base64_cores(value))}
    return sorted({form for part in parts for form in _spellings(part)}, key=len, reverse=True)


MARKER = "[redacted]"
_NUMBER = re.compile(r"[-+.0-9eE]+")


def _without(text: str, needles: list[str], cut_off: bool = False) -> str:
    for needle in needles:
        text = text.replace(needle, MARKER)
    if cut_off:
        started = (n for needle in needles for n in range(4, len(needle)) if text.endswith(needle[:n]))
        text = text[:len(text) - max(started, default=0)]
    return text


def redact(text: str, secrets, *, cut_off: bool = False) -> str:
    """Replace any of `secrets` appearing in `text` with a marker, also written
    as a URL, JSON, HTML or base64 writes it.

    A server can send back what it was sent: "invalid token sk-abc..." in an
    error, or a whole request it echoes. Whatever a request with a stored key in
    it brings back passes through here before a person, a model or a log sees
    it, and before it is cut: half a key is not found any more. `cut_off` is for
    a text that was cut already: it also loses the start of a key at its end.
    """
    return _without(str(text), _needles(secrets), cut_off)


def redact_all(value, secrets):
    """`value`, any mix of what JSON holds, with `secrets` redacted from each string in it. A number
    that shows one becomes the marker."""
    needles = _needles(secrets)
    shortest = min(map(len, needles), default=0)
    numbers = [needle for needle in needles if _NUMBER.fullmatch(needle)]

    def clean(part):
        if isinstance(part, str):
            return _without(part, needles) if len(part) >= shortest else part
        if numbers and isinstance(part, (int, float)):
            return MARKER if any(needle in str(part) for needle in numbers) else part
        if isinstance(part, dict):
            return {clean(key): clean(inner) for key, inner in part.items()}
        if isinstance(part, (list, tuple)):
            return [clean(inner) for inner in part]
        return part

    return clean(value)


def without_routing_headers(headers: dict) -> dict:
    """`headers` without those that could lead a request with a key in it past the key's address."""
    clean = {}
    for name, value in headers.items():
        lowered = str(name).strip().lower()
        if lowered in _ROUTING_HEADERS or lowered.startswith(_ROUTING_HEADER_PREFIXES):
            logger.warning("Dropping header '%s' from a request with a key", name)
            continue
        clean[name] = value
    return clean


def sanitize_headers(headers: dict) -> dict:
    """Drop headers the caller may not set, and reject header injection."""
    clean: dict[str, str] = {}
    for name, value in (headers or {}).items():
        lowered = str(name).strip().lower()
        if lowered in _RESERVED_HEADERS or lowered.startswith(_RESERVED_HEADER_PREFIXES):
            logger.warning("Dropping reserved header '%s' from a tool request", name)
            continue
        text = "" if value is None else str(value)
        if "\n" in text or "\r" in text or "\n" in str(name) or "\r" in str(name):
            raise UnsafeRequestError("UNSAFE_REQUEST_HEADER_NEWLINE", header=name)
        clean[str(name)] = text
    return clean


def with_params(url: str, params: dict | None) -> str:
    """`url` with `params` after the query it already has. httpx's own `params=` replaces that
    query, which would drop a template's literal one (`?api_key={{credential.token}}`)."""
    if not params:
        return url
    import httpx

    parts = urlsplit(url)
    query = httpx.URL(url).copy_merge_params(params).query.decode("ascii")
    return urlunsplit((parts.scheme, parts.netloc, parts.path, query, parts.fragment))


async def request(
    method: str,
    url: str,
    *,
    customer_id: str | None,
    headers: dict | None = None,
    params: dict | None = None,
    json_body=None,
    form_body: dict | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    via=None,
) -> HttpResponse:
    """Perform one validated request. Raises UnsafeRequestError before any
    network activity when the destination is not allowed. `customer_id` is who
    chose the address; None for one of ours. On a host with a connector net
    (ports/connector_net.py) the request is the net's to make, for `via`."""
    import httpx

    import ports

    upper = (method or "").upper()
    if upper not in ALLOWED_METHODS:
        raise UnsafeRequestError("UNSAFE_REQUEST_METHOD_NOT_ALLOWED", method=method)
    url = with_params(url, params)

    if (net := ports.installed("connector_net")) is not None:
        return await net.request(
            via, upper, url, headers=sanitize_headers(headers or {}), json_body=json_body,
            form_body=form_body, timeout=timeout, max_bytes=max_bytes,
        )

    destination = await beside_the_loop(validated_destination, url, customer_id=customer_id)
    safe_headers = sanitize_headers(headers or {})

    kwargs = {}
    if json_body is not None:
        kwargs["json"] = json_body
    elif form_body is not None:
        kwargs["data"] = form_body

    async with httpx.AsyncClient(
        timeout=timeout,
        follow_redirects=False,  # see the module docstring
        max_redirects=0,
        trust_env=False,
        transport=pinned_transport(httpx, destination),
    ) as client:
        async with client.stream(upper, url, headers=safe_headers, **kwargs) as response:
            chunks: list[bytes] = []
            total = 0
            truncated = False
            async for chunk in response.aiter_bytes():
                total += len(chunk)
                if total > max_bytes:
                    chunks.append(chunk[: max_bytes - (total - len(chunk))])
                    truncated = True
                    break
                chunks.append(chunk)
            body = b"".join(chunks)

    encoding = response.encoding or "utf-8"
    try:
        text = body.decode(encoding, errors="replace")
    except LookupError:
        text = body.decode("utf-8", errors="replace")

    return HttpResponse(
        status_code=response.status_code,
        headers=dict(response.headers),
        text=text,
        truncated=truncated,
    )
