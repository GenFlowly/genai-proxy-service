"""
Platform vector DB clusters for PAYGO customers: which shared Zilliz
cluster holds a customer's vectors, and the credentials to reach it.

A cluster is a SystemApiKeys row of kind VECTOR_DB, vendor zilliz: the
token in encryptedKey, the endpoint in encryptedEndpoint, and
assignedCustomers, the number of customers assigned to it. Collections on
it are the shared '{type}_{model}' ones every cluster has, with tenancy in
the customer_id partition key (utils.vector_db), so every client handed out
for a platform cluster is a TenantGuardedClient scoped to one customer.

Sticky assignment: a customer's vectors are always read from the cluster
they were written to, so a cluster is picked once per customer, never per
call. The assignment lives on the customer's CustomerVectorDBConfig row as
`platformClusterId` (plus `platformTier`, `platformAssignedAt`), a row that
carries no endpoint and no token: the proxy reads a row as "the customer's
own vector DB" only when it has an endpoint. Rules:

  * A customer's own cluster (endpoint and token on the row) always wins;
    an assignment on the same row stays, so their older vectors can still
    be deleted from the platform cluster.
  * A PAYGO customer (or an admin-panel account) with no row, or a row with
    neither, is assigned on their first vector operation: an ACTIVE cluster
    their tier may use, the one with the fewest assigned customers, then
    the fewest rows. One TransactWriteItems records it: an UpdateItem on the
    customer's row conditional on attribute_not_exists(platformClusterId),
    and an UpdateItem ADDing 1 to the cluster's assignedCustomers,
    conditional on the cluster being ACTIVE. Two processes racing agree on
    the first writer's cluster; the loser reads it back.
  * A tier change moves nothing. A STANDBY, RETIRING or INVALID cluster
    keeps serving the customers already on it; only new assignments skip
    it. The proxy refuses to retire a cluster that has assigned customers
    or rows.
  * Customers that are neither PAYGO nor admin-panel accounts are never
    assigned, and an assignment they still hold only serves deletes.
  * While PAYGO is off (paygo.enabled()) no customer is assigned a cluster
    or served from one, whatever their row holds; an assignment made while
    it was on still serves deletes, so a purge reaches those vectors.

Reads: an assignment is held in memory for ASSIGNMENT_TTL_SECONDS per
customer, and the cluster's credentials come from the in-process key pool
(decrypted once per ciphertext), so a PAYGO customer's vector operation
costs no DynamoDB and no KMS call while the entry lives.
"""
import logging
import os
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import List, Optional

from encoding_library.observability import count
from encoding_library.utils import paygo
from encoding_library.utils.paygo import TtlCache
from encoding_library.utils.platform_keys import (
    KIND_VECTOR_DB,
    STATUS_ACTIVE,
    STATUS_RETIRED,
    default_pool,
    tier_may_use,
)

logger = logging.getLogger(__name__)

ASSIGNMENT_ATTRIBUTE = "platformClusterId"
ASSIGNED_TIER_ATTRIBUTE = "platformTier"
ASSIGNED_AT_ATTRIBUTE = "platformAssignedAt"
ASSIGNED_CUSTOMERS_ATTRIBUTE = "assignedCustomers"

ASSIGNMENT_TTL_SECONDS = 60.0
_MAX_CACHED_ASSIGNMENTS = 50_000
_ASSIGN_ATTEMPTS = 5
_CONFLICT_BACKOFF_SECONDS = 0.05

# Customer ids the platform clusters accept: the ids the proxy generates.
# Anything else could escape a filter or collide after the partition key's
# 64-character cut.
CUSTOMER_ID_PATTERN = re.compile(r"^[A-Za-z0-9-]{1,64}$")

_assignments = TtlCache(ASSIGNMENT_TTL_SECONDS, _MAX_CACHED_ASSIGNMENTS)


def _config_table() -> str:
    return os.environ.get("CUSTOMER_VECTOR_DB_CONFIG_TABLE", "CustomerVectorDBConfig")


def _keys_table() -> str:
    return os.environ.get("SYSTEM_API_KEYS_TABLE", "SystemApiKeys")


@dataclass(frozen=True)
class ClusterTarget:
    """A platform cluster to connect to. `endpoint` and `token` are
    secrets: never log, store or return them."""

    cluster_id: str
    endpoint: str = field(repr=False)
    token: str = field(repr=False)


def clear_cache() -> None:
    """Drops every cached assignment (tests, and a process that changed one)."""
    _assignments.clear()


def forget(customer_id: str) -> None:
    """Drops one customer's cached assignment."""
    _assignments.invalidate(customer_id)


def cached_cluster(customer_id: str) -> Optional[ClusterTarget]:
    """The customer's platform cluster while their assignment is in memory,
    else None (the caller then reads their row). Always None while PAYGO is
    off."""
    if not paygo.enabled():
        return None
    hit, cluster_id = _assignments.get(customer_id)
    if not hit:
        return None
    return cluster_target(cluster_id, customer_id)


def cluster_target(cluster_id: str, customer_id: str = "") -> ClusterTarget:
    """The credentials of platform cluster `cluster_id`, from the pool.
    Raises NoPlatformVectorDB when the pool has no usable row of that id
    (unknown, RETIRED, or not decryptable)."""
    from encoding_library.utils.vector_db import NoPlatformVectorDB

    entry = default_pool().entry(KIND_VECTOR_DB, cluster_id)
    if entry is None or entry.status == STATUS_RETIRED or not entry.plaintext or not entry.endpoint:
        count("platform_vector_db_resolve_total", result="cluster_unavailable")
        logger.error(
            "Platform vector DB cluster %s of customer %s is not available (unknown, retired or undecryptable)",
            cluster_id, customer_id,
        )
        raise NoPlatformVectorDB(customer_id)
    return ClusterTarget(cluster_id, entry.endpoint, entry.plaintext)


def assigned_cluster(customer_id: str, cluster_id: Optional[str], assign: bool) -> ClusterTarget:
    """The platform cluster of a customer whose CustomerVectorDBConfig row
    holds no endpoint and token of their own; `cluster_id` is the
    assignment on that row (None without one). With `assign`, a PAYGO
    customer without one gets one (see the module docstring). Raises
    VectorDBNotConfigured when the customer has none and gets none (or is
    neither PAYGO nor an admin-panel account, or PAYGO is off, with no read),
    NoPlatformVectorDB when no cluster can serve them."""
    from encoding_library.utils.vector_db import NoPlatformVectorDB, VectorDBNotConfigured

    if not paygo.enabled() or not CUSTOMER_ID_PATTERN.match(customer_id or "") or not (cluster_id or assign):
        raise VectorDBNotConfigured(customer_id)
    tier = paygo.account_of(customer_id).platform_tier
    if tier is None:
        raise VectorDBNotConfigured(customer_id)
    if not cluster_id:
        cluster_id = _assign(customer_id, tier)
        if cluster_id is None:
            count("platform_vector_db_resolve_total", result="no_cluster")
            raise NoPlatformVectorDB(customer_id)
    target = cluster_target(cluster_id, customer_id)
    _assignments.put(customer_id, cluster_id)
    return target


class PlatformClusterUnavailable(RuntimeError):
    """The platform cluster a customer is assigned to can't be reached from
    here (unknown, retired or undecryptable): a delete must fail and be
    retried rather than read as "nothing to delete"."""


def deletable_cluster(customer_id: str, cluster_id: Optional[str]) -> Optional[ClusterTarget]:
    """The platform cluster `cluster_id` (the assignment on the customer's
    row), whatever the customer's class now, for deleting their vectors;
    None without an assignment. Raises PlatformClusterUnavailable when the
    cluster isn't usable."""
    from encoding_library.utils.vector_db import NoPlatformVectorDB

    if not cluster_id or not CUSTOMER_ID_PATTERN.match(customer_id or ""):
        return None
    try:
        return cluster_target(cluster_id, customer_id)
    except NoPlatformVectorDB:
        raise PlatformClusterUnavailable(f"Platform vector DB cluster {cluster_id} is not available") from None


def assignable_clusters(tier: str, exclude=()) -> List:
    """ACTIVE clusters a customer on `tier` may be assigned to, best first:
    fewest assigned customers, then fewest rows, then id. Pool entries."""
    entries = default_pool().entries(KIND_VECTOR_DB).values()
    out = [
        e for e in entries
        if e.status == STATUS_ACTIVE and e.key_id not in exclude and tier_may_use(tier, e.tier)
        and e.plaintext and e.endpoint
    ]
    return sorted(out, key=lambda e: (e.assigned, e.row_count, e.key_id))


def _assign(customer_id: str, tier: str) -> Optional[str]:
    """Assigns a cluster to the customer and returns its id, or the id
    another process assigned first; None when no cluster fits."""
    from botocore.exceptions import ClientError

    excluded = set()
    for attempt in range(_ASSIGN_ATTEMPTS):
        candidates = assignable_clusters(tier, excluded)
        if not candidates:
            return None
        cluster = candidates[0]
        try:
            _write_assignment(customer_id, cluster.key_id, tier)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") != "TransactionCanceledException":
                raise
            reasons = [r.get("Code") for r in e.response.get("CancellationReasons") or []]
            if (reasons and reasons[0] == "ConditionalCheckFailed") or "TransactionConflict" in reasons:
                winner = read_assignment(customer_id, consistent=True)
                if winner:
                    count("platform_vector_db_assign_total", result="lost_race")
                    return winner
            if len(reasons) > 1 and reasons[1] == "ConditionalCheckFailed":
                excluded.add(cluster.key_id)
                continue
            if "TransactionConflict" in reasons:
                time.sleep(_CONFLICT_BACKOFF_SECONDS * (attempt + 1))
                continue
            raise
        cluster.assigned += 1
        count("platform_vector_db_assign_total", result="assigned")
        logger.info("Customer %s assigned to platform vector DB cluster %s (%s)", customer_id, cluster.key_id, tier)
        return cluster.key_id
    return None


def _write_assignment(customer_id: str, cluster_id: str, tier: str) -> None:
    """One TransactWriteItems: an UpdateItem on CustomerVectorDBConfig (PK
    customerId) setting the assignment, conditional on
    attribute_not_exists(platformClusterId), and an UpdateItem on
    SystemApiKeys (PK keyId) ADDing 1 to assignedCustomers, conditional on
    the row being an ACTIVE VECTOR_DB cluster."""
    at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    paygo._client().transact_write_items(TransactItems=[
        {"Update": {
            "TableName": _config_table(),
            "Key": {"customerId": {"S": customer_id}},
            "UpdateExpression": "SET #cluster = :cluster, #tier = :tier, #at = :at",
            "ConditionExpression": "attribute_not_exists(#cluster)",
            "ExpressionAttributeNames": {
                "#cluster": ASSIGNMENT_ATTRIBUTE, "#tier": ASSIGNED_TIER_ATTRIBUTE, "#at": ASSIGNED_AT_ATTRIBUTE,
            },
            "ExpressionAttributeValues": {
                ":cluster": {"S": cluster_id}, ":tier": {"S": tier}, ":at": {"S": at},
            },
        }},
        {"Update": {
            "TableName": _keys_table(),
            "Key": {"keyId": {"S": cluster_id}},
            "UpdateExpression": "ADD #assigned :one",
            "ConditionExpression": "attribute_exists(#keyId) AND #kind = :kind AND #status = :active",
            "ExpressionAttributeNames": {
                "#assigned": ASSIGNED_CUSTOMERS_ATTRIBUTE, "#keyId": "keyId", "#kind": "kind", "#status": "status",
            },
            "ExpressionAttributeValues": {
                ":one": {"N": "1"}, ":kind": {"S": KIND_VECTOR_DB}, ":active": {"S": STATUS_ACTIVE},
            },
        }},
    ])


def read_assignment(customer_id: str, consistent: bool = False) -> Optional[str]:
    """The cluster id on the customer's CustomerVectorDBConfig row: one
    GetItem on the table key (customerId), projected to the assignment."""
    item = paygo._client().get_item(
        TableName=_config_table(),
        Key={"customerId": {"S": customer_id}},
        ProjectionExpression="#cluster",
        ExpressionAttributeNames={"#cluster": ASSIGNMENT_ATTRIBUTE},
        ConsistentRead=consistent,
    ).get("Item") or {}
    return (item.get(ASSIGNMENT_ATTRIBUTE) or {}).get("S") or None
