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
      Host, Content-Length and the hop-by-hop headers are ours to set.

SAFE_CLIENT_DENIED_HOST_SUFFIXES (comma-separated) adds suffixes to the
refused names; it cannot remove any.
"""
import ipaddress
import logging
import os
import socket
from dataclasses import dataclass
from urllib.parse import urlsplit

from graph_tools.messages import CodedMessage

logger = logging.getLogger(__name__)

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

# Headers the caller may not set: transport-level concerns we own, plus the
# hop-by-hop set, which has no meaning end-to-end.
_RESERVED_HEADERS = frozenset({
    "host", "content-length", "transfer-encoding", "connection",
    "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
    "trailer", "upgrade", "expect",
})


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


def redact(text: str, secrets) -> str:
    """Replace any of `secrets` appearing in `text` with a marker.

    Upstream services echo credentials back in error messages more often than
    you would hope ("invalid token sk-abc..."), and those messages end up in
    logs. Since the values are in hand at the point of logging, scrub them
    rather than trusting every upstream to be careful.
    """
    out = str(text)
    for value in secrets or []:
        if isinstance(value, str) and len(value) >= 6:
            out = out.replace(value, "[redacted]")
    return out


def sanitize_headers(headers: dict) -> dict:
    """Drop headers the caller may not set, and reject header injection."""
    clean: dict[str, str] = {}
    for name, value in (headers or {}).items():
        lowered = str(name).lower()
        if lowered in _RESERVED_HEADERS:
            logger.warning("Dropping reserved header '%s' from a tool request", name)
            continue
        text = "" if value is None else str(value)
        if "\n" in text or "\r" in text or "\n" in str(name) or "\r" in str(name):
            raise UnsafeRequestError("UNSAFE_REQUEST_HEADER_NEWLINE", header=name)
        clean[str(name)] = text
    return clean


async def request(
    method: str,
    url: str,
    *,
    headers: dict | None = None,
    params: dict | None = None,
    json_body=None,
    form_body: dict | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
) -> HttpResponse:
    """Perform one validated request. Raises UnsafeRequestError before any
    network activity when the destination is not allowed."""
    import httpx

    upper = (method or "").upper()
    if upper not in ALLOWED_METHODS:
        raise UnsafeRequestError("UNSAFE_REQUEST_METHOD_NOT_ALLOWED", method=method)

    destination = validated_destination(url)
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
        async with client.stream(
            upper, url, headers=safe_headers, params=params or None, **kwargs
        ) as response:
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
