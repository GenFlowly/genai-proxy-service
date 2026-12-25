"""A customer's own vector-DB endpoint is an address they typed, so the engine
checks it before encoding_library connects to it (F-20).

The endpoint arrives KMS-encrypted or sealed on the device, so only the engine
sees it in the clear; the library then opens a Milvus connection to it, with
TLS only for an https URL. install() wraps the library's one connect path for
a customer's own cluster (vector_db._own_client, used by get_milvus_client and
get_milvus_clients_for_delete), so every caller gets the check: https only,
port 443 or 19530, and a host safe_client accepts (no internal name such as
.internal/.flycast/.fly.dev/.local, every resolved address public). A refused
endpoint raises VectorDbEndpointRefused before any connection. Platform
clusters come from our own configuration and are not wrapped.

gRPC resolves the name again when it connects, so a DNS answer that changes
after this check is not pinned; the check runs on every client request, and
the library caches a connection per endpoint.
"""
import logging
from urllib.parse import urlsplit

from graph.messages import CodedMessage
from graph_tools.providers.safe_client import UnsafeRequestError, resolve_public_addresses

logger = logging.getLogger(__name__)

ALLOWED_PORTS = frozenset({443, 19530})
REFUSED_CODE = "VECTOR_DB_ENDPOINT_REFUSED"


class VectorDbEndpointRefused(CodedMessage, ValueError):
    """The customer's vector-DB endpoint isn't one the engine connects to."""


def check_endpoint(endpoint) -> None:
    """Raise VectorDbEndpointRefused unless `endpoint` is an https URL on an
    allowed port whose host safe_client accepts."""
    try:
        parts = urlsplit(str(endpoint or "").strip())
        port = parts.port or 443
    except ValueError:
        raise VectorDbEndpointRefused(REFUSED_CODE, host="") from None
    host = parts.hostname or ""
    if parts.scheme != "https" or not host or port not in ALLOWED_PORTS:
        raise VectorDbEndpointRefused(REFUSED_CODE, host=host)
    try:
        resolve_public_addresses(host, port)
    except UnsafeRequestError:
        raise VectorDbEndpointRefused(REFUSED_CODE, host=host) from None


def install() -> None:
    """Wrap encoding_library's connect path for a customer's own cluster with
    check_endpoint. Idempotent."""
    from encoding_library.utils import vector_db

    original = vector_db._own_client
    if getattr(original, "_endpoint_checked", False):
        return

    def checked_own_client(customer_id, endpoint, token, *args, **kwargs):
        try:
            check_endpoint(endpoint)
        except VectorDbEndpointRefused:
            logger.warning("Refused the vector DB endpoint of customer=%s (%s)", customer_id, REFUSED_CODE)
            raise
        return original(customer_id, endpoint, token, *args, **kwargs)

    checked_own_client._endpoint_checked = True
    vector_db._own_client = checked_own_client
