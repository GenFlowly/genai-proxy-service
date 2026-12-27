"""A customer's own vector-DB endpoint is an address they typed, so the engine
checks it before encoding_library connects to it (F-20).

The endpoint arrives KMS-encrypted or sealed on the device, so only the engine
sees it in the clear; the library then opens a Milvus connection to it, with
TLS only for an https URL. install() wraps the library's one connect path for
a customer's own cluster (vector_db._own_client, used by get_milvus_client and
get_milvus_clients_for_delete), so every caller gets the check: https only,
port 443 or 19530, and a host safe_client accepts (no internal name such as
.internal/.flycast/.local, every resolved address public). A refused endpoint
raises VectorDbEndpointRefused before any connection. Platform clusters come
from our own configuration and are not wrapped.

clients_for_delete() is get_milvus_clients_for_delete for purges: a refused
own endpoint is left out instead of failing the purge, so the customer's
vectors on the platform cluster are still deleted.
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


class VectorDbConnectionIncomplete(RuntimeError):
    """The customer's row names a cluster of their own but holds no token for it."""

    def __init__(self):
        super().__init__("the stored vector DB connection has no token")


def check_endpoint(endpoint) -> None:
    """Raise VectorDbEndpointRefused unless `endpoint` is an https URL on an
    allowed port whose host safe_client accepts, resolving the name now."""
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
            # Resolved here, the step before pymilvus opens its channel. Not
            # pinned: gRPC resolves the name again when it connects (and when a
            # cached channel reconnects), so a DNS answer that changes in that
            # window is not caught; the check repeats on every client request.
            check_endpoint(endpoint)
        except VectorDbEndpointRefused:
            logger.warning("Refused the vector DB endpoint of customer=%s (%s)", customer_id, REFUSED_CODE)
            raise
        return original(customer_id, endpoint, token, *args, **kwargs)

    checked_own_client._endpoint_checked = True
    vector_db._own_client = checked_own_client


def clients_for_delete(customer_id: str) -> list:
    """Every cluster that may hold the customer's vectors, for deleting them:
    their own when its endpoint passes check_endpoint, and the platform cluster
    their row is assigned to. A connection sealed on the device is one value
    under `endpoint`, with no `token` on the row. Raises the refusal when the
    own endpoint is refused and there is no platform cluster (a purge then
    fails rather than report vectors it couldn't reach as gone), and
    VectorDbConnectionIncomplete for a row whose connection can't be read.
    VectorDBNotConfigured, which callers report as nothing to delete, only for
    a row with no connection of their own and no platform cluster."""
    from encoding_library.utils import platform_vector_db, sealed_keys, vector_db

    install()
    item = vector_db._config_item(customer_id)
    clients = []
    unreachable = None
    stored = item.get("endpoint")
    if stored and not sealed_keys.is_sealed(stored) and not item.get("token"):
        logger.warning("The vector DB connection of customer=%s has no token", customer_id)
        unreachable = VectorDbConnectionIncomplete()
    elif stored:
        endpoint, token = vector_db._own_credentials(customer_id, item)
        try:
            clients.append(vector_db._own_client(customer_id, endpoint, token, record_usage=True))
        except VectorDbEndpointRefused as e:
            unreachable = e
    cluster = platform_vector_db.deletable_cluster(customer_id, item.get(vector_db.PLATFORM_CLUSTER_ATTRIBUTE))
    if cluster is not None:
        clients.append(vector_db._platform_client(customer_id, cluster, record_usage=True))
    if not clients:
        if unreachable is not None:
            raise unreachable
        raise vector_db.VectorDBNotConfigured(customer_id)
    return clients
