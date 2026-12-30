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

install() also puts each try the library makes, to connect and on a client, within
the time of the search it is for (graph.off_loop).

clients_for_delete() is get_milvus_clients_for_delete for purges: the platform
cluster comes first, so the customer's vectors there are deleted even when their
own cluster can't be used, which then fails the purge.
"""
import inspect
import logging
from collections.abc import Iterator
from urllib.parse import urlsplit

from content_logging import without_error_texts
from graph import off_loop
from graph.messages import CodedMessage
from graph_tools.providers.safe_client import UnsafeRequestError, resolve_public_addresses

logger = logging.getLogger(__name__)

# pymilvus prints a failed request with its whole filter, which names a customer and their items; the error it
# raises comes to the caller all the same. A filter, for pymilvus sets its loggers' levels when it is imported,
# which can be later than this. The library logs each attempt that failed, with that error.
logging.getLogger("pymilvus.decorators").addFilter(lambda record: record.levelno < logging.ERROR)
logging.getLogger("encoding_library.utils.retry").addFilter(without_error_texts)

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
    check_endpoint, and its tries with off_loop's limit. Idempotent."""
    from encoding_library.utils import vector_db

    _limit_tries(vector_db)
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


def _limit_tries(vector_db) -> None:
    connect, cached = vector_db.retry_call, vector_db._cached_milvus_client
    # A library that takes `time_left` keeps its connecting within off_loop's limit itself.
    connects_in_time = getattr(connect, "_in_time", False) or "time_left" in inspect.signature(connect).parameters

    def connect_in_time(client_class, *args, **kwargs):
        return connect(off_loop.in_time(client_class), *args, **kwargs)

    def cached_in_time(endpoint, token):
        return off_loop.limited_tries(cached(endpoint, token))

    connect_in_time._in_time = cached_in_time._in_time = True
    if not connects_in_time:
        vector_db.retry_call = connect_in_time
    if not getattr(cached, "_in_time", False):
        vector_db._cached_milvus_client = cached_in_time


def clients_for_delete(customer_id: str) -> Iterator:
    """Every cluster that may hold the customer's vectors, one after the other,
    for deleting them: the platform cluster their row is assigned to, then their
    own when its endpoint passes check_endpoint. Raises when their own can't be
    used, after the platform cluster was handed out: a cluster of theirs that is
    gone for good never keeps their vectors on ours, and a purge that missed one
    never reads as done. A connection sealed on the device is one value under
    `endpoint`, with no `token` on the row. VectorDBNotConfigured, which callers
    report as nothing to delete, only for a row with neither."""
    from encoding_library.utils import platform_vector_db, sealed_keys, vector_db

    install()
    item = vector_db._config_item(customer_id)
    cluster = platform_vector_db.deletable_cluster(customer_id, item.get(vector_db.PLATFORM_CLUSTER_ATTRIBUTE))
    if cluster is not None:
        yield vector_db._platform_client(customer_id, cluster, record_usage=True)
    stored = item.get("endpoint")
    if not stored:
        if cluster is None:
            raise vector_db.VectorDBNotConfigured(customer_id)
        return
    if not sealed_keys.is_sealed(stored) and not item.get("token"):
        raise VectorDbConnectionIncomplete()
    endpoint, token = vector_db._own_credentials(customer_id, item)
    yield vector_db._own_client(customer_id, endpoint, token, record_usage=True)
