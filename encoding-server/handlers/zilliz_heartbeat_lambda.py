"""Scheduled Zilliz heartbeat: one real read a day against every customer's
connected cluster and every platform cluster, so a Zilliz free cluster never
sits through the 7 days of inactivity after which Zilliz suspends it while
the customer is away.

Zilliz doesn't define which calls count as activity, so the ping is a one-row
query on one of the customer's shared collections rather than a metadata-only
call; a cluster with no shared collections yet only gets list_collections.
A cluster that is already suspended can't be woken from here (Zilliz's resume
API is dedicated-cluster only): its pings fail until the customer resumes it
from the Zilliz console.

Customer clusters are the CustomerVectorDBConfig rows that hold an endpoint;
rows that only carry a platform cluster assignment are covered by their
cluster. Platform clusters (SystemApiKeys rows of kind VECTOR_DB, every
status but RETIRED) also get their capacity recorded for the admin page:
collectionCount, rowCount (Milvus's row count per collection, summed) and
capacityCheckedAt on the cluster's row. Their ping reads no customer's rows.

None of these calls is anyone's usage (record_usage=False, and the platform
clusters' client counts nothing): no customer asked for them.
"""
import logging
import os
import random
from collections import Counter
from datetime import datetime, timezone
from typing import Any, Dict, List

from encoding_library.observability import count, setup_logging, track
from encoding_library.utils import paygo
from encoding_library.utils.platform_keys import KIND_VECTOR_DB, STATUS_RETIRED, default_pool
from encoding_library.utils.platform_vector_db import ClusterTarget
from encoding_library.utils.vector_db import (
    CUSTOMER_ID_FIELD,
    VectorDBNotConfigured,
    collection_data_type,
    customer_filter,
    get_milvus_client,
    platform_cluster_admin_client,
    vector_db_table,
)
from services.content_logging import default_log_level
from services import vector_db_endpoints

setup_logging("encoding-server", level=default_log_level())
logger = logging.getLogger()
# Before any connection to a customer's own vector DB (services/vector_db_endpoints.py).
vector_db_endpoints.install()

CALL_TIMEOUT_SECONDS = 10.0
# A ping against an unreachable cluster can spend ~40 s in connect/call
# retries; stop starting new pings once less than this is left so the run
# ends with its summary instead of a Lambda timeout.
STOP_WHEN_REMAINING_MS = 60_000
# The customer id no row carries: the platform ping's filter matches nothing.
_NO_CUSTOMER = ""


def _customer_ids() -> List[str]:
    """Customers with a cluster of their own: a Scan of CustomerVectorDBConfig
    (a daily job) filtered to rows with an endpoint, projected to customerId."""
    ids: List[str] = []
    kwargs: Dict[str, Any] = {
        "ProjectionExpression": "customerId",
        "FilterExpression": "attribute_exists(#endpoint)",
        "ExpressionAttributeNames": {"#endpoint": "endpoint"},
    }
    while True:
        page = vector_db_table.scan(**kwargs)
        ids.extend(item["customerId"] for item in page.get("Items", []) if item.get("customerId"))
        if "LastEvaluatedKey" not in page:
            return ids
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def _ping(customer_id: str) -> str:
    try:
        client = get_milvus_client(customer_id, record_usage=False, assign=False)
        shared = sorted(
            name for name in client.list_collections(timeout=CALL_TIMEOUT_SECONDS)
            if collection_data_type(name)
        )
        if not shared:
            return "no_collections"
        client.query(
            collection_name=shared[0],
            filter=customer_filter(customer_id),
            output_fields=[CUSTOMER_ID_FIELD],
            limit=1,
            timeout=CALL_TIMEOUT_SECONDS,
        )
        return "ok"
    except VectorDBNotConfigured:
        return "not_configured"
    except Exception as e:
        logger.warning("Zilliz heartbeat failed for customer %s: %s", customer_id, type(e).__name__)
        return "error"


def _record_capacity(cluster_id: str, collections: int, rows: int) -> None:
    """One UpdateItem on SystemApiKeys (PK keyId) setting collectionCount,
    rowCount and capacityCheckedAt, conditional on the row existing."""
    at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    paygo._client().update_item(
        TableName=os.environ.get("SYSTEM_API_KEYS_TABLE", "SystemApiKeys"),
        Key={"keyId": {"S": cluster_id}},
        UpdateExpression="SET #collections = :collections, #rows = :rows, #at = :at",
        ConditionExpression="attribute_exists(#keyId)",
        ExpressionAttributeNames={
            "#collections": "collectionCount", "#rows": "rowCount", "#at": "capacityCheckedAt", "#keyId": "keyId",
        },
        ExpressionAttributeValues={
            ":collections": {"N": str(collections)}, ":rows": {"N": str(rows)}, ":at": {"S": at},
        },
    )


def _check_cluster(entry) -> str:
    """Pings one platform cluster and records its capacity."""
    try:
        client = platform_cluster_admin_client(ClusterTarget(entry.key_id, entry.endpoint, entry.plaintext))
        names = sorted(client.list_collections(timeout=CALL_TIMEOUT_SECONDS))
        rows = 0
        for name in names:
            stats = client.get_collection_stats(collection_name=name, timeout=CALL_TIMEOUT_SECONDS) or {}
            rows += int(stats.get("row_count", 0) or 0)
        shared = [name for name in names if collection_data_type(name)]
        if shared:
            client.query(
                collection_name=shared[0],
                filter=customer_filter(_NO_CUSTOMER),
                output_fields=[CUSTOMER_ID_FIELD],
                limit=1,
                timeout=CALL_TIMEOUT_SECONDS,
            )
        _record_capacity(entry.key_id, len(names), rows)
        return "ok" if shared else "no_collections"
    except Exception as e:
        logger.warning("Zilliz heartbeat failed for platform cluster %s: %s", entry.key_id, type(e).__name__)
        return "error"


def _platform_clusters() -> list:
    try:
        entries = default_pool().entries(KIND_VECTOR_DB).values()
    except Exception as e:
        logger.warning("Platform vector DB clusters not loaded: %s", type(e).__name__)
        return []
    return sorted(
        (e for e in entries if e.status != STATUS_RETIRED and e.plaintext and e.endpoint),
        key=lambda e: e.key_id,
    )


@track("zilliz_heartbeat")
def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    cluster_statuses: Counter = Counter(_check_cluster(entry) for entry in _platform_clusters())
    for status, n in cluster_statuses.items():
        count("zilliz_heartbeat_total", n, status=status, source="platform")

    customer_ids = _customer_ids()
    # Shuffled so that if a run does stop early, the same customers aren't
    # the ones skipped every day.
    random.shuffle(customer_ids)

    statuses: Counter = Counter()
    for customer_id in customer_ids:
        if context is not None and context.get_remaining_time_in_millis() < STOP_WHEN_REMAINING_MS:
            statuses["skipped"] += len(customer_ids) - sum(statuses.values())
            break
        statuses[_ping(customer_id)] += 1

    for status, n in statuses.items():
        count("zilliz_heartbeat_total", n, status=status)
    logger.info(
        "Zilliz heartbeat over %d customer(s): %s; %d platform cluster(s): %s",
        len(customer_ids), dict(statuses), sum(cluster_statuses.values()), dict(cluster_statuses),
    )
    return {
        "customers": len(customer_ids),
        "statuses": dict(statuses),
        "platformClusters": dict(cluster_statuses),
    }
