import hashlib
import json
import os
import logging
import re
import threading
from collections import OrderedDict

import boto3
from botocore.config import Config
from typing import List, Optional, Tuple

from encoding_library.core.config import RagConfig
from encoding_library.core.net.time_limit import seconds_left
from encoding_library.observability import count
from encoding_library.utils import sealed_keys
from encoding_library.utils.retry import RetryingProxy, retry_call
from encoding_library.utils.secrets_cache import kms_decrypt

logger = logging.getLogger(__name__)

region_name = os.environ.get('AWS_REGION', 'us-east-1')
# A customer's cluster is not reached before both have answered: a host that is stopped at a limit cannot wait
# the driver's 60 seconds for each try. The tries are for a short throttle, which not every caller tries again after.
AWS_SECONDS = RagConfig.aws_timeout_from_env()
AWS_CONFIG = Config(connect_timeout=AWS_SECONDS, read_timeout=AWS_SECONDS,
                    retries={"mode": "standard", "total_max_attempts": 4})
dynamodb = boto3.resource('dynamodb', region_name=region_name, config=AWS_CONFIG)
kms_client = boto3.client('kms', region_name=region_name, config=AWS_CONFIG)

VECTOR_DB_TABLE_NAME = os.environ.get('CUSTOMER_VECTOR_DB_CONFIG_TABLE', 'CustomerVectorDBConfig')
vector_db_table = dynamodb.Table(VECTOR_DB_TABLE_NAME)

# The platform cluster assignment on a CustomerVectorDBConfig row (see
# utils.platform_vector_db).
PLATFORM_CLUSTER_ATTRIBUTE = "platformClusterId"


class VectorDBNotConfigured(Exception):
    """The customer has no (or an incomplete) CustomerVectorDBConfig row and
    no platform cluster — a customer state, not an infrastructure failure.
    `platform_cluster_id` is the platform cluster assignment the row holds
    instead of an endpoint and token, if any. A real DynamoDB/KMS failure
    propagates as its own exception instead of being folded into this one."""

    def __init__(self, customer_id: str, platform_cluster_id: Optional[str] = None):
        self.customer_id = customer_id
        self.platform_cluster_id = platform_cluster_id
        super().__init__(f"No vector DB configured for customer '{customer_id}'.")


class NoPlatformVectorDB(VectorDBNotConfigured):
    """A PAYGO customer no platform cluster can serve right now (none of
    their tier, or their assigned one unavailable). Carries the proxy's
    NO_PLATFORM_KEY code; callers that handle VectorDBNotConfigured treat it
    the same way."""

    code = "NO_PLATFORM_KEY"
    params: dict = {}

    def __init__(self, customer_id: str):
        super().__init__(customer_id)
        self.args = ("No platform vector database is available for this account right now.",)


class VectorDBUnusable(Exception):
    """The customer's row names a cluster of their own, and no client can be
    made of it. That is no VectorDBNotConfigured: the cluster may hold their
    vectors, so whoever deletes them has not deleted them yet."""

    code = "vector_db_unusable"

    def __init__(self, customer_id: str):
        self.customer_id = customer_id
        super().__init__(self.code)


class TenantIsolationError(Exception):
    """A call on a platform cluster that isn't scoped to the customer the
    client was issued to. Raised before anything reaches Milvus."""


def _config_item(customer_id: str) -> dict:
    """The customer's CustomerVectorDBConfig row: one GetItem on the table
    key (customerId), eventually consistent. Empty when there is none."""
    response = vector_db_table.get_item(Key={'customerId': customer_id})
    return response.get('Item') or {}


def _has_connection(item: dict) -> bool:
    """Whether a CustomerVectorDBConfig row holds a whole connection: one
    sealed on the device is under `endpoint` alone, without a `token`."""
    endpoint = item.get('endpoint')
    return sealed_keys.is_sealed(endpoint) or bool(endpoint and item.get('token'))


def _own_credentials(customer_id: str, item: dict) -> Tuple[str, str]:
    endpoint = item.get('endpoint')
    if sealed_keys.is_sealed(endpoint):
        # A connection sealed on the device (UA-635): the whole {"endpoint", "token"}
        # document is one blob under `endpoint`, bound to the account and vendor.
        document = json.loads(sealed_keys.open_sealed(
            endpoint, sealed_keys.vector_db_aad(customer_id, item.get('vendor') or ''), kms_client,
            {"customerId": customer_id, "vectorDb": item.get('vendor') or ''},
        ))
        return document['endpoint'], document['token']
    if not _has_connection(item):
        cluster_id = item.get(PLATFORM_CLUSTER_ATTRIBUTE) or None
        if cluster_id is None:
            count("vector_db_not_configured_total")
        raise VectorDBNotConfigured(customer_id, cluster_id)
    return kms_decrypt(endpoint, kms_client), kms_decrypt(item['token'], kms_client)


def get_zilliz_credentials(customer_id: str) -> Tuple[str, str]:
    """
    The customer's own Zilliz endpoint and token: one GetItem on their
    CustomerVectorDBConfig row, decrypted through the process-wide secrets
    cache (one KMS Decrypt per ciphertext per TTL per process). Raises
    VectorDBNotConfigured when the row holds no endpoint and token of the
    customer's own, naming the platform cluster assignment it holds
    instead, if any; any other failure (DynamoDB/KMS unreachable)
    propagates as-is.
    """
    return _own_credentials(customer_id, _config_item(customer_id))


# MilvusClient methods that never reach the cluster: building a schema or
# index parameters locally, closing the connection. Every other method
# called through the client (search, query, get, insert, upsert, delete,
# create_collection, drop_collection, has_collection, describe_collection,
# list_collections, flush, ...) is one operation of that name in the
# customer's usage.
_LOCAL_CALLS = {"close", "create_schema", "create_field_schema", "prepare_index_params"}


def _record_vector_db_op(customer_id: str, op_name: str, success: bool) -> None:
    # success is intentionally unused: a failed-after-retries op still
    # consumed real Zilliz compute on each attempt, so it's counted too —
    # see encoding_library.utils.usage_tracking.record_vector_db_op.
    if op_name in _LOCAL_CALLS:
        return
    try:
        from encoding_library.utils.usage_tracking import record_vector_db_op
        record_vector_db_op(customer_id, op_name)
    except Exception:
        logger.warning("Failed to record vector_db usage op=%s", op_name, exc_info=True)


# MilvusClients are cached per (endpoint, token hash) — the same identity
# pymilvus (>=2.5) uses to dedupe the underlying gRPC channel. pymilvus never
# disconnects registered channels on its own, so uncached per-call
# construction retained one channel per credential rotation for the process
# lifetime. Every MilvusClient in this codebase is constructed through this
# cache, which is what makes close-on-evict safe: an evicted entry is the
# only owner of its connection alias. Credentials still resolve per call, so
# a rotation takes effect immediately as a new cache key.
_MILVUS_CACHE_MAX = 64
_milvus_cache: "OrderedDict[tuple, object]" = OrderedDict()
_milvus_cache_lock = threading.Lock()
# One try to connect; all of them end within core.net.time_limit, where a caller has set one.
CONNECT_SECONDS = 10.0


def _cached_milvus_client(endpoint: str, token: str):
    cache_key = (endpoint, hashlib.sha256(token.encode("utf-8")).hexdigest())
    with _milvus_cache_lock:
        client = _milvus_cache.get(cache_key)
        if client is not None:
            _milvus_cache.move_to_end(cache_key)
            return client

    from pymilvus import MilvusClient

    def connect():
        return MilvusClient(uri=endpoint, token=token, timeout=min(CONNECT_SECONDS, seconds_left()),
                            secure=endpoint.startswith("https://"))

    client = retry_call(connect, operation="milvus.connect", time_left=seconds_left)
    logger.info("MilvusClient connected")

    evicted = []
    with _milvus_cache_lock:
        existing = _milvus_cache.get(cache_key)
        if existing is not None:
            # Lost a construction race: the duplicate shares the winner's
            # deduped channel, so dropping it unclosed leaks nothing — and
            # closing it would disconnect the shared alias under the winner.
            return existing
        _milvus_cache[cache_key] = client
        while len(_milvus_cache) > _MILVUS_CACHE_MAX:
            evicted.append(_milvus_cache.popitem(last=False)[1])
    for old in evicted:
        try:
            old.close()
        except Exception:
            logger.warning("Failed to close evicted MilvusClient", exc_info=True)
    return client


def _normalized_endpoint(endpoint: str) -> str:
    endpoint = endpoint.rstrip('/')
    if endpoint.startswith("https://") and endpoint.count(":") == 1:
        endpoint = f"{endpoint}:443"
    return endpoint


def _record_cluster_op(cluster_id: str, op_name: str) -> None:
    if op_name in _LOCAL_CALLS:
        return
    try:
        from encoding_library.utils.usage_tracking import record_vector_db_cluster_op
        record_vector_db_cluster_op(cluster_id, op_name)
    except Exception:
        logger.warning("Failed to record platform cluster op=%s", op_name, exc_info=True)


def _own_client(customer_id: str, endpoint: str, token: str, record_usage: bool):
    try:
        client = _cached_milvus_client(_normalized_endpoint(endpoint), token)
        # Every Milvus call (search/insert/delete/...) retries with backoff
        # and is counted in the Cost and Usage rollup under its method name
        # (both on success and on failed-after-retries, by design).
        on_complete = (
            (lambda op_name, ok: _record_vector_db_op(customer_id, op_name, ok))
            if record_usage else None
        )
        return RetryingProxy(client, operation="milvus", on_complete=on_complete)
    except Exception as e:
        logger.error(f"Failed to connect to Milvus for customer {customer_id}: {type(e).__name__}")
        raise


def _platform_client(customer_id: str, cluster, record_usage: bool):
    """A TenantGuardedClient on platform cluster `cluster`
    (platform_vector_db.ClusterTarget) for one customer. Each operation is
    counted for the customer (unless record_usage=False) and for the
    cluster."""
    try:
        client = _cached_milvus_client(_normalized_endpoint(cluster.endpoint), cluster.token)
    except Exception as e:
        logger.error(
            "Failed to connect to platform vector DB cluster %s for customer %s: %s",
            cluster.cluster_id, customer_id, type(e).__name__,
        )
        raise

    def on_complete(op_name, ok):
        if record_usage:
            _record_vector_db_op(customer_id, op_name, ok)
        _record_cluster_op(cluster.cluster_id, op_name)

    return TenantGuardedClient(
        RetryingProxy(client, operation="milvus", on_complete=on_complete), customer_id, cluster.cluster_id,
    )


def get_milvus_client(customer_id: str, record_usage: bool = True, assign: bool = True):
    """
    Authenticated Milvus client for the given customer: their own cluster
    when their CustomerVectorDBConfig row holds an endpoint and token (read
    per call, as before, so a rotation takes effect at once), else for a
    PAYGO customer their platform cluster (utils.platform_vector_db), as a
    TenantGuardedClient that refuses anything not scoped to them. A
    platform assignment is cached per customer, so those calls make no
    DynamoDB or KMS call while it lives. The underlying connection is
    shared through _cached_milvus_client.

    assign=False never assigns a platform cluster: for calls that only
    need one the customer already has (creating collections ahead of use).

    record_usage=False keeps the client's calls out of the customer's Cost
    and Usage rollup: for platform-initiated traffic the customer never asked
    for (the scheduled Zilliz heartbeat).
    """
    from encoding_library.utils import platform_vector_db

    cluster = platform_vector_db.cached_cluster(customer_id)
    if cluster is None:
        try:
            endpoint, token = get_zilliz_credentials(customer_id)
        except VectorDBNotConfigured as missing:
            cluster = platform_vector_db.assigned_cluster(customer_id, missing.platform_cluster_id, assign)
        else:
            return _own_client(customer_id, endpoint, token, record_usage)
    return _platform_client(customer_id, cluster, record_usage)


class _OpenedOnUse:
    """A client that is made when something is first asked of it. What keeps
    it from being made is raised then, and every time again."""

    __slots__ = ("_open", "_client")

    def __init__(self, open_client):
        self._open = open_client
        self._client = None

    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)
        if self._client is None:
            self._client = self._open()
        return getattr(self._client, name)


def get_milvus_clients_for_delete(customer_id: str) -> list:
    """
    Every cluster that may hold the customer's vectors, for deleting them one
    after the other: the platform cluster their row is assigned to, which
    keeps the vectors they wrote while on PAYGO after they connect their own,
    then their own (the connection on their row, sealed on the device or not).
    One GetItem on their row; never assigns a cluster.

    Theirs behind ours is opened by the first call made on it; alone, it is
    opened here. What keeps it from being opened is raised then:
    VectorDBUnusable when the row's connection is not whole, else the failure
    itself. So a cluster of theirs that is gone keeps no vectors on ours, and
    a purge that missed it fails and is tried again.

    Raises VectorDBNotConfigured, nothing to delete, only when there is
    neither, and platform_vector_db.PlatformClusterUnavailable (not a
    VectorDBNotConfigured) when the assigned cluster can't be used.
    """
    from encoding_library.utils import platform_vector_db

    item = _config_item(customer_id)

    def own():
        endpoint, token = _own_credentials(customer_id, item) if _has_connection(item) else (None, None)
        if not endpoint or not token:
            raise VectorDBUnusable(customer_id)
        return _own_client(customer_id, endpoint, token, record_usage=True)

    clients = []
    cluster = platform_vector_db.deletable_cluster(customer_id, item.get(PLATFORM_CLUSTER_ATTRIBUTE))
    if cluster is not None:
        clients.append(_platform_client(customer_id, cluster, record_usage=True))
    if item.get('endpoint'):
        clients.append(_OpenedOnUse(own) if clients else own())
    if not clients:
        raise VectorDBNotConfigured(customer_id)
    return clients


def platform_cluster_admin_client(cluster):
    """A plain client on platform cluster `cluster` (a
    platform_vector_db.ClusterTarget) for platform jobs that read no
    customer's rows (the heartbeat's capacity read): no tenant guard, not
    counted as anyone's usage. Never hand it to customer code."""
    return RetryingProxy(
        _cached_milvus_client(_normalized_endpoint(cluster.endpoint), cluster.token), operation="milvus",
    )


def is_platform_client(client) -> bool:
    """Whether `client` was issued for a platform cluster."""
    return isinstance(client, TenantGuardedClient)


# ── Tenant guard for platform clusters ───────────────────────────────────────
#
# A platform cluster holds many customers' rows in the same shared
# collections, so a single unscoped search, query or delete would read or
# remove other customers' vectors. Every client issued for one wraps the
# Milvus client in a TenantGuardedClient bound to the customer it was issued
# to. Default deny: only the methods below exist on it.
#
#   * search, query, delete: `filter` must be exactly customer_filter(cid),
#     or customer_filter(cid, extra) with `extra` one parenthesized group
#     (string literals skipped, the group closing at the very end), so the
#     customer term is AND-ed with everything else. `ids`, `expr`,
#     `partition_names` are refused. search also takes a key allow-list
#     (`instruction_key in ["…", …]` on the instructions collections,
#     `part_key in ["…", …]` on those and the parts collections): the unified
#     search's lookup of shared instructions and parts, whose keys the proxy
#     has already checked the caller may read. A key is never empty: an empty
#     instruction_key marks a part's row, whichever customer's it is.
#   * insert, upsert: every row must carry customer_id == cid.
#   * create_collection: only a shared '{type}_{model}' or 'rag_vectors_{size}'
#     name, with a schema
#     whose customer_id field is the partition key.
#   * list_collections, has_collection, describe_collection: metadata only.
#   * get, drop_collection, flush, iterators and everything else: refused.

_GUARD_METADATA_CALLS = frozenset({"list_collections", "has_collection", "describe_collection"})
_GUARD_LOCAL_CALLS = frozenset({"create_schema", "create_field_schema", "prepare_index_params"})
_REFUSED_KWARGS = ("ids", "pks", "expr", "partition_names", "partition_name")
_MAX_FILTER_LENGTH = 65_536
_KEYED_FILTERS = {
    collection_type: re.compile(fields + r' in \["(?:[^"\\]|\\.)+"(?:, "(?:[^"\\]|\\.)+")*\]')
    for collection_type, fields in (("instructions", "(?:instruction_key|part_key)"), ("parts", "part_key"))
}


def _group_closes_at_end(text: str, open_index: int) -> bool:
    """Whether the '(' at open_index closes exactly at the end of `text`
    and not before, skipping string literals ("…" or '…', backslash
    escapes) as Milvus's expression lexer does."""
    depth = 0
    i = open_index
    end = len(text) - 1
    while i <= end:
        ch = text[i]
        if ch in ('"', "'"):
            i += 1
            while i <= end and text[i] != ch:
                if text[i] in ("\n", "\r"):
                    return False
                i += 2 if text[i] == "\\" else 1
            if i > end:
                return False
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i == end
            if depth < 0:
                return False
        i += 1
    return False


class TenantGuardedClient:
    """A Milvus client for one customer on a platform cluster; see the
    comment above for what it lets through."""

    __slots__ = ("_inner", "_customer_id", "_cluster_id", "_base_filter")

    def __init__(self, inner, customer_id: str, cluster_id: str):
        from encoding_library.utils.platform_vector_db import CUSTOMER_ID_PATTERN

        if not CUSTOMER_ID_PATTERN.match(customer_id or ""):
            raise TenantIsolationError("A platform vector DB client needs a valid customer id")
        object.__setattr__(self, "_inner", inner)
        object.__setattr__(self, "_customer_id", customer_id)
        object.__setattr__(self, "_cluster_id", cluster_id)
        object.__setattr__(self, "_base_filter", customer_filter(customer_id))

    @property
    def platform_cluster_id(self) -> str:
        return self._cluster_id

    def __setattr__(self, name, value):
        raise AttributeError("TenantGuardedClient is read-only")

    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)
        if name in _GUARD_METADATA_CALLS or name in _GUARD_LOCAL_CALLS:
            return getattr(self._inner, name)
        self._refuse(name, "not allowed on a platform cluster")

    def __repr__(self) -> str:
        return f"TenantGuardedClient(cluster={self._cluster_id}, customer={self._customer_id})"

    def _refuse(self, op: str, reason: str):
        count("vector_db_tenant_refused_total", operation=op)
        logger.error(
            "Refused %s on platform vector DB cluster %s for customer %s: %s",
            op, self._cluster_id, self._customer_id, reason,
        )
        raise TenantIsolationError(f"Refused {op} on a platform vector DB cluster: {reason}")

    def _check_kwargs(self, op: str, kwargs: dict) -> None:
        for name in _REFUSED_KWARGS:
            if name in kwargs:
                self._refuse(op, f"'{name}' is not allowed")

    def _scoped(self, text) -> bool:
        if not isinstance(text, str) or len(text) > _MAX_FILTER_LENGTH:
            return False
        base = self._base_filter
        if text == base:
            return True
        prefix = f"{base} and ("
        return text.startswith(prefix) and text.endswith(")") and _group_closes_at_end(text, len(prefix) - 1)

    def _check_filter(self, op: str, text, collection_name=None, keyed: bool = False) -> None:
        if self._scoped(text):
            return
        keyed_filter = _KEYED_FILTERS.get(collection_data_type(str(collection_name))) if keyed else None
        if (keyed_filter is not None and isinstance(text, str) and len(text) <= _MAX_FILTER_LENGTH
                and keyed_filter.fullmatch(text)):
            return
        self._refuse(op, "the filter is not scoped to the customer")

    def _check_rows(self, op: str, data) -> list:
        rows = [data] if isinstance(data, dict) else list(data or [])
        if not rows:
            self._refuse(op, "no rows")
        for row in rows:
            if not isinstance(row, dict) or row.get(CUSTOMER_ID_FIELD) != self._customer_id:
                self._refuse(op, "a row's customer_id is not the customer's")
        return rows

    def search(self, collection_name, data, filter=None, **kwargs):
        self._check_kwargs("search", kwargs)
        self._check_filter("search", filter, collection_name, keyed=True)
        return self._inner.search(collection_name=collection_name, data=data, filter=filter, **kwargs)

    def query(self, collection_name, filter=None, **kwargs):
        self._check_kwargs("query", kwargs)
        self._check_filter("query", filter)
        return self._inner.query(collection_name=collection_name, filter=filter, **kwargs)

    def delete(self, collection_name, filter=None, **kwargs):
        self._check_kwargs("delete", kwargs)
        self._check_filter("delete", filter)
        return self._inner.delete(collection_name=collection_name, filter=filter, **kwargs)

    def insert(self, collection_name, data, **kwargs):
        self._check_kwargs("insert", kwargs)
        rows = self._check_rows("insert", data)
        return self._inner.insert(collection_name=collection_name, data=rows, **kwargs)

    def upsert(self, collection_name, data, **kwargs):
        # Milvus deletes an upsert's row ids in every partition, whoever owns the row there.
        self._refuse("upsert", "it would remove other customers' rows with the same id")

    def create_collection(self, collection_name, *args, schema=None, **kwargs):
        if args:
            self._refuse("create_collection", "quick-setup collections are not allowed")
        if collection_data_type(str(collection_name)) is None:
            self._refuse("create_collection", "only shared collections are allowed")
        fields = getattr(schema, "fields", None) or []
        if not any(getattr(f, "name", None) == CUSTOMER_ID_FIELD and getattr(f, "is_partition_key", False)
                   for f in fields):
            self._refuse("create_collection", "the schema has no customer_id partition key")
        return self._inner.create_collection(collection_name=collection_name, schema=schema, **kwargs)


# ── Shared multi-tenant collections ──────────────────────────────────────────
#
# One collection per (data type, embedding model), shared by every customer on
# the cluster: '{type_token}_{model_name_with_underscores}' (e.g.
# 'notes_voyage_4_large'). Tenancy lives in the customer_id partition-key
# field on every row, so EVERY search/query/delete on a shared collection must
# carry a customer_id filter — build it with customer_filter(). This replaces
# the per-customer '{customerId}_{type}_{model}' naming, which needed
# customers × types collections and exceeded Zilliz's per-DB collection quota.

CUSTOMER_ID_FIELD = "customer_id"
CUSTOMER_ID_MAX_LENGTH = 64

# First '_'-segment of a shared collection name → the data type it holds. The
# instructions collections hold the parts' rows too (PartProcessor); a parts
# collection is an earlier one, which is read and cleaned up but never made.
KNOWN_TYPE_TOKENS = ("email", "notes", "memory", "conversation", "instructions", "parts")


def shared_collection_name(type_token: str, model_name: str = None) -> str:
    """Shared collection for a data type + embedding model (platform default
    model when None). type_token must be one of KNOWN_TYPE_TOKENS."""
    from encoding_library.utils.model_registry import resolve_model

    _, resolved_name = resolve_model(None, model_name)
    return f"{type_token}_{resolved_name.replace('-', '_')}"


# The collections by vector size (encoding_library.adapters.zilliz), which hold every data type but notes and emails.
VECTORS_BY_SIZE = "rag_vectors"
_BY_SIZE_NAME = re.compile(VECTORS_BY_SIZE + r"_[1-9][0-9]*")


def collection_data_type(name: str) -> str:
    """Data-type token of a shared collection name, VECTORS_BY_SIZE for one of
    those, or None for anything else (legacy per-customer collections, unknown
    names)."""
    if _BY_SIZE_NAME.fullmatch(name):
        return VECTORS_BY_SIZE
    token = name.split("_", 1)[0]
    return token if token in KNOWN_TYPE_TOKENS else None


_ROW_ID_MAX_BYTES = 256


def _row_owner(customer_id: str) -> str:
    return hashlib.sha256(customer_id.encode()).hexdigest()[:16] + ":"


def row_id(customer_id: str, key: str, number: int) -> str:
    """The id of an item's chunk, `<hash of the customer>:{key}_{number}`: every writer of the shared
    collections names a row like this, the engine too (ports/cloud/vectors.py). Milvus deletes by id
    within a partition, and customers share partitions, so an id names its customer. A key too long for
    an id stands in it as its hash; the row's key field has it whole."""
    whole = f"{_row_owner(customer_id)}{key}_{number}"
    if len(whole.encode()) <= _ROW_ID_MAX_BYTES:
        return whole
    return f"{_row_owner(customer_id)}{hashlib.sha256(key.encode()).hexdigest()[:32]}_{number}"


def _named_by(customer_id: str, stored_id: str) -> Optional[Tuple[str, int]]:
    """The (key, number) a row_id of the customer was made of; None for any other id."""
    owner = _row_owner(customer_id)
    key, _, number = stored_id[len(owner):].rpartition("_")
    return (key, int(number)) if stored_id.startswith(owner) and key and number.isdigit() else None


def renumbered_row_id(customer_id: str, stored_id: str, number: int) -> str:
    """The same item's row_id for another chunk; an id of any other form as it is."""
    named = _named_by(customer_id, stored_id)
    return row_id(customer_id, named[0], number) if named else stored_id


def earlier_row_ids(customer_id: str, stored_id: str) -> List[str]:
    """What a chunk with this row_id was called before, for a writer that replaces it: `{key}_{number}` by the
    pipeline, `{key}#{number}` by a re-embed, and `{kind}:{key}#{number}` by a Mac's push (a part's key has its
    kind in front already)."""
    named = _named_by(customer_id, stored_id)
    if not named:
        return []
    key, number = named
    pushed = () if key.startswith("part:") else ("message", "memory", "instruction")
    return [f"{key}_{number}", f"{key}#{number}", *(f"{kind}:{key}#{number}" for kind in pushed)]


def fit(value: Optional[str], max_bytes: int) -> str:
    """The text cut to a VARCHAR field's size, which Milvus counts in bytes."""
    return (value or "").encode()[:max_bytes].decode(errors="ignore")


def escape_filter_value(value: str) -> str:
    """Escape a string for safe interpolation into a Milvus filter expression."""
    return value.replace("\\", "\\\\").replace('"', '\\"')


def customer_filter(customer_id: str, extra: str = None) -> str:
    """Milvus filter expression scoping an operation to one customer's rows,
    optionally AND-ed with an extra expression. Including the partition-key
    equality lets Milvus prune to the customer's partition."""
    base = f'{CUSTOMER_ID_FIELD} == "{escape_filter_value(customer_id)}"'
    return f"{base} and ({extra})" if extra else base


def add_customer_id_field(schema) -> None:
    """Add the customer_id partition-key field to a collection schema. Every
    shared-collection schema must include this."""
    from pymilvus import DataType

    schema.add_field(
        field_name=CUSTOMER_ID_FIELD,
        datatype=DataType.VARCHAR,
        max_length=CUSTOMER_ID_MAX_LENGTH,
        is_partition_key=True,
    )


def ensure_collection(client, collection_name: str, schema, index_params) -> bool:
    """Create a collection if missing, tolerating a concurrent creator (two
    lambdas racing the same first write). Returns True when this call created
    it."""
    if client.has_collection(collection_name):
        return False
    try:
        client.create_collection(
            collection_name=collection_name, schema=schema, index_params=index_params
        )
        return True
    except Exception:
        # Lost a creation race → the collection exists now; anything else is a
        # real failure the caller must see.
        if client.has_collection(collection_name):
            logger.info(f"Collection '{collection_name}' was created concurrently")
            return False
        raise
