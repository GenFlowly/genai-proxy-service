import atexit
import os
import logging
import queue
import threading
from datetime import datetime, timezone
from decimal import Decimal
from typing import Callable, Optional

import boto3

logger = logging.getLogger(__name__)

region_name = os.environ.get('AWS_REGION', 'us-east-1')
dynamodb = boto3.resource('dynamodb', region_name=region_name)

CUSTOMER_API_USAGE_TABLE_NAME = os.environ.get('CUSTOMER_API_USAGE_TABLE', 'CustomerAIUsage')
customer_api_usage_table = dynamodb.Table(CUSTOMER_API_USAGE_TABLE_NAME)

SYSTEM_API_KEY_USAGE_TABLE_NAME = os.environ.get('SYSTEM_API_KEY_USAGE_TABLE', 'SystemApiKeyUsage')
system_api_key_usage_table = dynamodb.Table(SYSTEM_API_KEY_USAGE_TABLE_NAME)

# The FREE cap counter items (see utils.paygo): "cap#YYYY-MM-DD" and
# "cap#YYYY-MM", costUsd and requestCount, kept with ADD.
_CAP_PREFIX = "cap#"
# The proxy's SystemApiKeyUsageRepository cuts model names at this length.
_MAX_MODEL_LENGTH = 200


def _today_iso() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def _code(error: Exception) -> str:
    """AWS's code of a failure, or its class: never its message, which may quote the customer's row."""
    response = getattr(error, "response", None)
    code = (response.get("Error") or {}).get("Code") if isinstance(response, dict) else None
    return str(code or type(error).__name__)


def record_embedding_usage(
    customer_id: str,
    vendor: str,
    model: str,
    total_tokens: Optional[int],
    cost_usd: Optional[float],
    request_count: int = 1,
    platform_key_id: Optional[str] = None,
) -> None:
    """
    Fans one embedding call's usage into the CustomerAIUsage rollup — the
    Python-side counterpart of genai-proxy-server's
    UsageRollupRepository.incrementLlmUsage, same composite-sort-key scheme:
    "{date}#embedding#{vendor}#{model}". request_count is how many requests
    the vendor served: the API calls a create_embeddings made, or the items
    of a finished batch job.

    While PAYGO is on, the same requests and cost also go to the customer's
    FREE cap counters ("cap#YYYY-MM-DD", "cap#YYYY-MM"), for every customer
    whatever their class, and, when a platform key served the call, to that key's
    SystemApiKeyUsage day (the shapes the proxy writes). The rollup row is
    written at once; the other writes too in a Lambda, and off the caller's
    thread in a long-running server. Best-effort: never let a usage write
    failure break the embedding call it's instrumenting.
    """
    if not customer_id or not vendor or not model:
        return
    day = _today_iso()
    calls = max(int(request_count), 1)
    cost = Decimal(str(cost_usd)) if cost_usd is not None else None
    _write_embedding_rollup(customer_id, day, vendor, model, total_tokens, cost, calls)
    from encoding_library.utils import paygo

    if paygo.enabled():
        submit_usage_write(lambda: _add_cap_usage(customer_id, day, calls, cost))
    if platform_key_id:
        submit_usage_write(lambda: _add_key_usage(platform_key_id, day, model, total_tokens, calls, cost))


def _write_embedding_rollup(
    customer_id: str, day: str, vendor: str, model: str, total_tokens: Optional[int],
    cost: Optional[Decimal], calls: int,
) -> None:
    """One UpdateItem on the table key (customerId, "{day}#embedding#{vendor}#{model}")."""
    sort_key = f"{day}#embedding#{vendor}#{model}"

    update_expression_parts = ["SET #cat = :cat, #ven = :ven, #d3 = :d3"]
    add_parts = ["requestCount :calls"]
    names = {"#cat": "category", "#ven": "vendor", "#d3": "dim3"}
    values: dict = {
        ":cat": "embedding",
        ":ven": vendor,
        ":d3": model,
        ":calls": calls,
    }
    if total_tokens:
        add_parts.append("totalTokens :tokens")
        values[":tokens"] = int(total_tokens)
    if cost is not None:
        add_parts.append("costUsd :cost")
        # boto3's resource-level Table API rejects native floats for Number
        # attributes ("Float types are not supported. Use Decimal types
        # instead.") — str() first avoids binary-float representation noise.
        values[":cost"] = cost

    update_expression_parts.append(f"ADD {', '.join(add_parts)}")

    try:
        customer_api_usage_table.update_item(
            Key={'customerId': customer_id, 'usageDate': sort_key},
            UpdateExpression=' '.join(update_expression_parts),
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except Exception as e:
        logger.warning("Failed to record embedding usage vendor=%s model=%s code=%s", vendor, model, _code(e))


def _add_cap_usage(customer_id: str, day: str, calls: int, cost: Optional[Decimal]) -> None:
    """ADDs the requests (and the cost, when priced) to the customer's two
    cap counters: one UpdateItem each on the table key (customerId,
    "cap#{day}") and (customerId, "cap#{month}"), as the proxy's
    UsageRollupRepository.addCapUsage does. The first ADD creates the item."""
    add = "#count :n"
    names = {"#count": "requestCount"}
    values: dict = {":n": calls}
    if cost is not None:
        add += ", #cost :cost"
        names["#cost"] = "costUsd"
        values[":cost"] = cost
    for sort_key in (f"{_CAP_PREFIX}{day}", f"{_CAP_PREFIX}{day[:7]}"):
        try:
            customer_api_usage_table.update_item(
                Key={'customerId': customer_id, 'usageDate': sort_key},
                UpdateExpression=f"ADD {add}",
                ExpressionAttributeNames=names,
                ExpressionAttributeValues=values,
            )
        except Exception as e:
            logger.warning("Failed to add FREE cap usage to %s code=%s", sort_key, _code(e))


def _add_key_usage(
    key_id: str, day: str, model: str, total_tokens: Optional[int], calls: int, cost: Optional[Decimal]
) -> None:
    """ADDs one embedding call to a platform key's day in SystemApiKeyUsage.
    Embedding tokens are input tokens."""
    _add_key_counters(key_id, day, model, {
        "requestCount": calls,
        "inputTokens": int(total_tokens) if total_tokens else None,
        "costUsd": cost,
    })


def record_platform_key_llm_usage(
    key_id: str, vendor: str, model: str, input_tokens: int, output_tokens: int,
    cache_read_tokens: int = 0, cache_write_tokens: int = 0,
) -> None:
    """ADDs one LLM call on a platform key this process picked (the proxy
    never sees which key that was) to the key's SystemApiKeyUsage day: one
    request, the token buckets and costUsd from the catalog with the proxy's
    arithmetic (embedding_pricing.get_llm_cost_usd; left out when unpriced).
    vendor is the proxy's AIVendor name (OPENAI, CLAUDE, GEMINI, else the
    lowercase provider id). The customer's own usage and cap counters are
    not written here: the run's usage reaches the proxy, which writes them.
    At once in a Lambda, off the caller's thread in a server; best-effort."""
    if not key_id or not model:
        return
    day = _today_iso()

    def write() -> None:
        from encoding_library.utils.embedding_pricing import get_llm_cost_usd
        cost = get_llm_cost_usd(vendor, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
        _add_key_counters(key_id, day, model, {
            "requestCount": 1,
            "inputTokens": int(input_tokens or 0),
            "outputTokens": int(output_tokens or 0),
            "cacheReadTokens": int(cache_read_tokens or 0),
            "cacheWriteTokens": int(cache_write_tokens or 0),
            "costUsd": Decimal(str(cost)) if cost is not None else None,
        })

    submit_usage_write(write)


def _add_key_counters(key_id: str, day: str, model: str, counters: dict) -> None:
    """One UpdateItem on SystemApiKeyUsage's table key (keyId, usageDate
    "YYYY-MM-DD") ADDing each counter that isn't None to the day's totals and
    to the model's ("model#<model>#<counter>"), every name through a
    placeholder, as the proxy's SystemApiKeyUsageRepository.add does."""
    model = model[:_MAX_MODEL_LENGTH]
    names: dict = {}
    values: dict = {}
    adds = []
    for i, (counter, value) in enumerate((c, v) for c, v in counters.items() if v is not None):
        names[f"#t{i}"] = counter
        names[f"#m{i}"] = f"model#{model}#{counter}"
        values[f":v{i}"] = value
        adds.append(f"#t{i} :v{i}")
        adds.append(f"#m{i} :v{i}")
    try:
        system_api_key_usage_table.update_item(
            Key={'keyId': key_id, 'usageDate': day},
            UpdateExpression="ADD " + ", ".join(adds),
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except Exception:
        logger.warning("Usage of platform key %s not recorded", key_id, exc_info=True)


class _BackgroundWrites:
    """Usage writes a long-running server makes off the caller's thread: one
    daemon thread drains a bounded queue in order. A full queue runs the
    write on the caller's thread instead of dropping it; what is queued at
    exit is written by an atexit hook."""

    def __init__(self, max_pending: int = 10_000):
        self._queue: "queue.Queue[Callable[[], None]]" = queue.Queue(maxsize=max_pending)
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None

    def submit(self, write: Callable[[], None]) -> None:
        try:
            self._queue.put_nowait(write)
        except queue.Full:
            write()
            return
        with self._lock:
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._run, name="usage-writes", daemon=True)
                self._thread.start()

    def _run(self) -> None:
        while True:
            write = self._queue.get()
            try:
                write()
            except Exception:
                logger.warning("A usage write failed", exc_info=True)
            finally:
                self._queue.task_done()

    def drain(self) -> None:
        while True:
            try:
                write = self._queue.get_nowait()
            except queue.Empty:
                return
            try:
                write()
            except Exception:
                logger.warning("A usage write failed", exc_info=True)
            finally:
                self._queue.task_done()


def submit_usage_write(write: Callable[[], None]) -> None:
    """Runs a usage write at once in a Lambda, else off the caller's thread."""
    if _IN_LAMBDA:
        write()
    else:
        _background_writes.submit(write)


# Vector DB rows have no real per-request vendor price (the customer's own
# Zilliz cluster — we never see their bill), so only raw op counts are
# written here. genai-proxy-server's UsageSummaryService prices them at READ
# time against UsageRateCard; this module stays pricing-unaware on purpose.
_VECTOR_DB_VENDOR = "milvus"


def record_vector_db_op(customer_id: str, op_type: str) -> None:
    """
    Counts one Milvus operation in the CustomerAIUsage rollup — called for
    BOTH successful and failed-after-retries operations (see
    retry.RetryingProxy's on_complete hook, wired in vector_db.py): a failed
    op still consumed real Zilliz compute on each attempt, so counting only
    successes would under-report usage.

    In a Lambda the count is written at once (a frozen or reclaimed
    container would lose a background write). In a long-running server (the
    retrieval server) it is added up in process and written in the
    background by _VectorDbOpCounter, so a search that lists, describes and
    searches several collections waits on no usage write at all.
    Best-effort: never let a usage write failure break the Milvus call it's
    instrumenting.
    """
    if not customer_id or not op_type:
        return
    if _IN_LAMBDA:
        _write_vector_db_ops(customer_id, _today_iso(), op_type, 1)
    else:
        _vector_db_ops.add(customer_id, _today_iso(), op_type)


def flush_vector_db_ops() -> None:
    """Writes the operations counted in process so far (a no-op in a Lambda)."""
    _vector_db_ops.flush()
    _vector_db_cluster_ops.flush()


def record_vector_db_cluster_op(cluster_id: str, op_type: str) -> None:
    """
    Counts one Milvus operation on a platform vector DB cluster in its
    SystemApiKeyUsage day (keyId = the cluster's id): requestCount and the
    op's own "model#<op>#requestCount", no tokens and no dollars. The
    customer's own count is record_vector_db_op's. Written like it: at once
    in a Lambda, added up in process and written in the background in a
    server. Best-effort.
    """
    if not cluster_id or not op_type:
        return
    if _IN_LAMBDA:
        _write_cluster_ops(cluster_id, _today_iso(), op_type, 1)
    else:
        _vector_db_cluster_ops.add(cluster_id, _today_iso(), op_type)


def _write_cluster_ops(cluster_id: str, day: str, op_type: str, n: int) -> None:
    """ADDs n operations to the cluster's day in SystemApiKeyUsage (one
    UpdateItem on the table key, keyId and usageDate)."""
    _add_key_counters(cluster_id, day, op_type, {"requestCount": n})


def _write_vector_db_ops(customer_id: str, day: str, op_type: str, n: int) -> None:
    """ADDs n to opCount of the customer's "{day}#vector_db#milvus#{op_type}"
    row with one UpdateItem; the first ADD creates it."""
    try:
        customer_api_usage_table.update_item(
            Key={'customerId': customer_id, 'usageDate': f"{day}#vector_db#{_VECTOR_DB_VENDOR}#{op_type}"},
            UpdateExpression="SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD opCount :n",
            ExpressionAttributeNames={"#cat": "category", "#ven": "vendor", "#d3": "dim3"},
            ExpressionAttributeValues={
                ":cat": "vector_db",
                ":ven": _VECTOR_DB_VENDOR,
                ":d3": op_type,
                ":n": n,
            },
        )
    except Exception as e:
        logger.warning("Failed to record vector_db usage op_type=%s code=%s", op_type, _code(e))


_IN_LAMBDA = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))

# Seconds between background writes, and the most distinct (customer, day,
# op) counts held before a write is due at once.
_FLUSH_INTERVAL_SECONDS = 5.0
_MAX_PENDING = 1000


class _VectorDbOpCounter:
    """Vector DB operation counts added up in process and written by one
    daemon thread: one UpdateItem per (customer, day, op) every
    _FLUSH_INTERVAL_SECONDS instead of one per Milvus call, and never on the
    caller's thread. What is pending at exit is written by an atexit hook; a
    hard kill loses at most one interval's counts."""

    def __init__(self, write=None, interval: float = _FLUSH_INTERVAL_SECONDS):
        self._write = write or _write_vector_db_ops
        self._interval = interval
        self._lock = threading.Lock()
        self._pending: dict = {}
        self._wake = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def add(self, customer_id: str, day: str, op_type: str) -> None:
        key = (customer_id, day, op_type)
        with self._lock:
            self._pending[key] = self._pending.get(key, 0) + 1
            if len(self._pending) >= _MAX_PENDING:
                self._wake.set()
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._run, name="vector-db-usage", daemon=True)
                self._thread.start()

    def flush(self) -> None:
        with self._lock:
            pending, self._pending = self._pending, {}
        for (customer_id, day, op_type), n in pending.items():
            self._write(customer_id, day, op_type, n)

    def _run(self) -> None:
        while True:
            self._wake.wait(self._interval)
            self._wake.clear()
            try:
                self.flush()
            except Exception:
                logger.warning("Failed to write vector_db usage counts", exc_info=True)


_vector_db_ops = _VectorDbOpCounter()
_vector_db_cluster_ops = _VectorDbOpCounter(write=_write_cluster_ops)
atexit.register(flush_vector_db_ops)
_background_writes = _BackgroundWrites()
atexit.register(_background_writes.drain)


# Web search credits (Tavily) have no real per-request vendor price exposed
# to us either — same read-time-pricing posture as vector_db, see above.
_WEB_SEARCH_VENDOR = "tavily"


def record_web_search_usage(customer_id: str, search_depth: str, credits: int) -> None:
    """
    Fans one web_search tool call into the CustomerAIUsage rollup. dim3 is
    the Tavily search_depth ("basic"/"advanced"), which doubles as the
    UsageRateCard rateKey genai-proxy-server's UsageSummaryService looks up
    at read time. Best-effort: never let a usage write failure break the
    search call it's instrumenting.
    """
    if not customer_id or not search_depth:
        return
    sort_key = f"{_today_iso()}#web_search#{_WEB_SEARCH_VENDOR}#{search_depth}"

    try:
        customer_api_usage_table.update_item(
            Key={'customerId': customer_id, 'usageDate': sort_key},
            UpdateExpression="SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD creditCount :c, requestCount :one",
            ExpressionAttributeNames={"#cat": "category", "#ven": "vendor", "#d3": "dim3"},
            ExpressionAttributeValues={
                ":cat": "web_search",
                ":ven": _WEB_SEARCH_VENDOR,
                ":d3": search_depth,
                ":c": int(credits),
                ":one": 1,
            },
        )
    except Exception as e:
        logger.warning("Failed to record web_search usage search_depth=%s code=%s", search_depth, _code(e))
