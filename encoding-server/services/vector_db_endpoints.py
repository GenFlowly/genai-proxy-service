"""A customer's own vector-DB endpoint is an address they typed, so a Lambda
checks it before encoding_library connects to it (F-20).

The web app seals the endpoint on the device, so the proxy can't check it on
write; only the code that opens it sees it in the clear, and the library then
connects with TLS only for an https URL. install() wraps the library's one
connect path for a customer's own cluster (vector_db._own_client, behind
get_milvus_client and get_milvus_clients_for_delete): https only, port 443 or
19530, no internal name (.internal, .local, .flycast, single labels) and every
resolved address public. A refused endpoint raises VectorDbEndpointRefused
before any connection. Platform clusters come from our own configuration and
are not wrapped. The engine has the same check (genai-engine/engine/graph/
vector_db_endpoints.py); the library should take it in its next release.
"""
import ipaddress
import logging
import socket
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

ALLOWED_PORTS = frozenset({443, 19530})
REFUSED_CODE = "VECTOR_DB_ENDPOINT_REFUSED"

_INTERNAL_SUFFIXES = (".internal", ".local", ".localhost", ".localdomain", ".home.arpa", ".flycast")

_DENIED_NETWORKS = tuple(ipaddress.ip_network(block) for block in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
    "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
    "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32",
    "::/96", "::ffff:0:0/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/23", "2001:db8::/32",
    "2002::/16", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8",
))


class VectorDbEndpointRefused(RuntimeError):
    """The customer's vector-DB endpoint isn't one a Lambda connects to, or
    its name doesn't resolve now. No ValueError: encoding_library's core takes
    that for a fault of the item it was about to store."""

    def __init__(self, host: str):
        super().__init__(f"{REFUSED_CODE}: the vector database address isn't a public https address on 443 or 19530")
        self.code = REFUSED_CODE
        self.host = host


def _is_public(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved
            or ip.is_unspecified):
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.scope_id:
        return False
    return not any(ip in network for network in _DENIED_NETWORKS if network.version == ip.version)


def _internal_name(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return False
    except ValueError:
        pass
    return "." not in host or any(("." + host).endswith(suffix) for suffix in _INTERNAL_SUFFIXES)


def check_endpoint(endpoint) -> None:
    """Raise VectorDbEndpointRefused unless `endpoint` is an https URL on an
    allowed port whose host is a public name or address, resolving it now."""
    try:
        parts = urlsplit(str(endpoint or "").strip())
        port = parts.port or 443
    except ValueError:
        raise VectorDbEndpointRefused("") from None
    host = (parts.hostname or "").rstrip(".").lower()
    if parts.scheme != "https" or not host or port not in ALLOWED_PORTS or _internal_name(host):
        raise VectorDbEndpointRefused(host)
    try:
        ipaddress.ip_address(host)
        addresses = [host]
    except ValueError:
        try:
            addresses = sorted({info[4][0] for info in socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)})
        except OSError:
            raise VectorDbEndpointRefused(host) from None
    if not addresses or not all(_is_public(a) for a in addresses):
        raise VectorDbEndpointRefused(host)


def install() -> None:
    """Wrap encoding_library's connect path for a customer's own cluster with
    check_endpoint. Idempotent; call it at a handler's import."""
    from encoding_library.utils import vector_db

    original = vector_db._own_client
    if getattr(original, "_endpoint_checked", False):
        return

    def checked_own_client(customer_id, endpoint, token, *args, **kwargs):
        try:
            # Resolved the step before pymilvus opens its channel; gRPC resolves
            # the name again when it connects, so a DNS answer that changes in
            # that window is not caught. The check repeats on every client request.
            check_endpoint(endpoint)
        except VectorDbEndpointRefused:
            logger.warning("Refused a customer's vector DB endpoint (%s)", REFUSED_CODE)
            raise
        return original(customer_id, endpoint, token, *args, **kwargs)

    checked_own_client._endpoint_checked = True
    vector_db._own_client = checked_own_client
