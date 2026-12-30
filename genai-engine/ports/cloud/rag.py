"""The unified index of the cloud engine: encoding_library's Rag over Postgres
(the words), each customer's own cluster (the vectors) and DynamoDB (the
records). The engine only reads it: it indexes nothing and embeds questions
only.

Two lists of uses (`search`: POST /search, `tool`: search_knowledge_base and
search_memories, `recall`: the MEMORY node) say what it is for in a deployment:

* RAG_SEARCH_USES: these are answered by it, while RAG_INDEX_FED is on. The
  deploy sets that once the live proxy sends the index what people save, and
  takes it away before the proxy stops (deploy/index_switch.py).
* RAG_COMPARE_USES: these are answered as before. Beside the answer, and never
  before it, the same question is asked here and the two are compared in
  numbers. It takes no part of the answer's time, and embeds nothing: it uses
  the vectors the answer was made with, so no vendor is paid twice.

Without either, nothing here is built or imported. A use that is named is
answered as before until the index was built and its text table answered once.
What is in the way is logged as rag_not_ready when the server starts, and again
when it changes; a database that is away or has no table yet is asked again
every CHECK_AGAIN_SECONDS. Nobody who asks for a search waits for any of it.
From then on a store that fails is an error of the search: it is never "nothing
found".

Who may see what is the caller's to say: a customer's own partition, and the
items it names by the customer who holds them (Shared).
"""
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Collection, Mapping, NamedTuple, Optional, Sequence
from urllib.parse import urlsplit

from encoding_library.observability import count
from ports.cloud.lazy import cloud_module

logger = logging.getLogger(__name__)

SEARCH, TOOL, RECALL = "search", "tool", "recall"
USES = (SEARCH, TOOL, RECALL)
ANSWERS, COMPARES, FED = "RAG_SEARCH_USES", "RAG_COMPARE_USES", "RAG_INDEX_FED"

CONVERSATION, MEMORY, INSTRUCTION, PART = "conversation", "memory", "instruction", "part"
KINDS = (CONVERSATION, MEMORY, INSTRUCTION, PART)

# What a collection that says of no model holds (model_registry.resolve_model's default).
UNDESCRIBED_MODEL = "voyage/voyage-4-large"

_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_SUPABASE = (".supabase.com", ".supabase.co")
_TRANSACTION_POOLER_PORT = "6543"
# A partition no row belongs to.
_NOBODY = "-"


# {who holds the items: (kind, key) of each}
Shared = Mapping[str, Collection[tuple[str, str]]]


class Found(NamedTuple):
    """One result. `cosine` is None when only words found it; `owner` is whose
    item it is; `parent` a conversation's id, for one of its exchanges."""
    owner: str
    kind: str
    key: str
    parent: Optional[str]
    title: str
    text: str
    snippet: str
    cosine: Optional[float]
    match: str
    created_at: str
    meta: Mapping[str, Any]


@dataclass(frozen=True)
class Answer:
    """`mode`: hybrid, semantic_only, or keyword_only, which is an account
    without a key or a cluster, or one whose vendor or cluster failed.
    `part_failed`: a vendor or a cluster failed for some of what was asked."""
    found: Sequence[Found] = field(repr=False)
    mode: str = "keyword_only"
    part_failed: bool = False


class Before(NamedTuple):
    """A result of the search in use today, for compare(). `cosine` is None
    when words found it; `model` is the name of the one it was found in."""
    kind: str
    key: str
    cosine: Optional[float]
    model: str = ""


# --- the switch ----------------------------------------------------------------
def _named(variable: str) -> list[str]:
    return [name.strip().lower() for name in os.environ.get(variable, "").split(",") if name.strip()]


def _fed() -> bool:
    return os.environ.get(FED, "").strip().lower() == "on"


def answers(use: str) -> bool:
    """Whether this deployment answers a use from the unified index now. Reads no store and builds nothing."""
    return use in _named(ANSWERS) and _fed() and _ready(ANSWERS) is not None


def compares(use: str) -> bool:
    return use in _named(COMPARES) and use not in _named(ANSWERS) and _ready(COMPARES) is not None


def check() -> None:
    """Builds what the switched-on uses need, asks its text table for a row,
    and logs what came of it. Blocks: the server runs it on a thread when it
    starts. Never raises."""
    for variable in (ANSWERS, COMPARES):
        uses = _named(variable)
        if any(use not in USES for use in uses):
            _not_ready(variable, "unknown_use")
        if uses and variable == ANSWERS and not _fed():
            # Production logs warnings only, and what answers its searches is said there too.
            logger.warning("rag_not_fed variable=%s: these uses are answered as before", variable)
        elif uses:
            _switch(variable).check()


def _not_ready(variable: str, code: str) -> None:
    count("rag_not_ready_total", source=variable, code=code)
    logger.error("rag_not_ready variable=%s code=%s: these uses are answered as before", variable, code)


# The code of a search of which a part failed and the rest found nothing.
BY_MEANING_FAILED = "search_by_meaning_failed"


class SearchFailed(Exception):
    """A store or a vendor of the search failed. It says nothing but the `code`, so it may be logged whole."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def code_of(error: Exception) -> str:
    """The class or the code of a failure: its message may quote a question, a key or an address."""
    code = getattr(error, "code", None)
    return code if isinstance(code, str) and code else type(error).__name__


# --- the index -------------------------------------------------------------------
_lock = threading.Lock()
CHECK_AGAIN_SECONDS = 60.0
# What the server says of a text index whose table or schema is not there.
TABLE_MISSING = "text_table_missing"
_NO_SUCH_TABLE = frozenset({"postgres_failed_42P01", "postgres_failed_3F000"})


class _Switch:
    """The index behind one of the two variables. The one that compares has
    its own connections, so that it never holds one an answer waits for."""

    def __init__(self, variable: str):
        self._variable = variable
        self._checking = threading.Lock()
        self._built: Any = None
        self._again_at: Optional[float] = 0.0
        self._said: Optional[str] = None
        self._thread: Optional[threading.Thread] = None
        # Set once, when the text index has answered.
        self.rag: Any = None

    def check(self) -> None:
        with self._checking:
            if self.rag is not None or self._again_at is None:
                return
            try:
                if self._built is None:
                    # What the environment lacks it lacks until the next start.
                    self._again_at = None
                    self._built = _build(compare=self._variable == COMPARES)
                self._again_at = time.monotonic() + CHECK_AGAIN_SECONDS
                self._built.text.version(_NOBODY, CONVERSATION, _NOBODY)
                _require_own_stage(self._built.config.postgres_dsn)
            except Exception as e:
                code = code_of(e)
                self._say(TABLE_MISSING if code in _NO_SUCH_TABLE else code)
                return
            self.rag = self._built
            logger.warning("rag_ready variable=%s uses=%s", self._variable, ",".join(_named(self._variable)))

    def check_soon(self) -> None:
        """check() on a thread, when it is time for it and none runs."""
        if self._again_at is None or time.monotonic() < self._again_at or self._checking.locked():
            return
        with _lock:
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self.check, name="unified-search-check", daemon=True)
                self._thread.start()

    def _say(self, code: str) -> None:
        if code != self._said:
            self._said = code
            _not_ready(self._variable, code)

    def close(self) -> None:
        if self._thread is not None:
            self._thread.join()
        with self._checking:
            if self._built is not None and hasattr(self._built.text, "close"):
                self._built.text.close()


_switches: dict[str, _Switch] = {}


def _switch(variable: str) -> _Switch:
    with _lock:
        return _switches.setdefault(variable, _Switch(variable))


def _ready(variable: str):
    switch = _switch(variable)
    if switch.rag is None:
        switch.check_soon()
    return switch.rag


def reset() -> None:
    """For the tests."""
    global _comparing
    with _lock:
        switches, comparing = list(_switches.values()), _comparing
        _switches.clear()
        _comparing = None
    if comparing is not None:
        comparing.pool.shutdown(wait=True)
    for switch in switches:
        switch.close()


def _quiet_logs() -> None:
    # What these log names a customer, or the filter of a refused call with its item keys. Failures are counted by code.
    # The driver sets the levels of its loggers when it is imported, so it is imported first.
    cloud_module("pymilvus.milvus_client", "the unified search")
    for name in ("pymilvus", "pymilvus.milvus_client"):
        logging.getLogger(name).setLevel(logging.CRITICAL)


class PoolerRequired(RuntimeError):
    code = "DATABASE_TRANSACTION_POOLER_REQUIRED"

    def __init__(self):
        super().__init__(f"{self.code}: RAG_POSTGRES_DSN must name port {_TRANSACTION_POOLER_PORT} of Supabase's pooler")


def _require_transaction_pooler(dsn: str) -> None:
    """On Supabase, only the transaction pooler: in session mode a connection
    holds one of the project's few server connections for as long as it is
    open, and the durable runs need nearly all of them (development.md)."""
    parts = cloud_module("psycopg.conninfo", "the unified search").conninfo_to_dict(dsn)
    hosts = str(parts.get("host") or "").split(",")
    ports = str(parts.get("port") or "5432").split(",")
    ports = ports * len(hosts) if len(ports) == 1 else ports
    for host, port in zip(hosts, ports):
        if host.strip().lower().rstrip(".").endswith(_SUPABASE) and port.strip() != _TRANSACTION_POOLER_PORT:
            raise PoolerRequired()


def _dsn() -> Optional[str]:
    from ports.cloud.postgres_tls import tls_checked_url

    dsn = (os.environ.get("RAG_POSTGRES_DSN") or "").strip() or None
    if dsn is None:
        return None
    try:
        local = urlsplit(dsn).hostname in _LOCAL_HOSTS
    except ValueError:
        local = False
    if not local:
        _require_transaction_pooler(dsn)
    return tls_checked_url(dsn, required=not local, root_cert_pem=os.environ.get("RAG_POSTGRES_SSL_ROOT_CERT"),
                           name="RAG_POSTGRES_DSN", cert_name="RAG_POSTGRES_SSL_ROOT_CERT")


class NotOurIndex(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _require_own_stage(dsn: str) -> None:
    """The Lambdas of this stage have signed in to the index (encoding-server/postgres/grants.sql). An address that was
    given to the wrong stage has none of theirs, and what it holds is other people's words. An index on this machine
    has no Lambdas."""
    if urlsplit(dsn).hostname in _LOCAL_HOSTS:
        return
    psycopg = cloud_module("psycopg", "the unified search")
    try:
        with psycopg.connect(dsn, connect_timeout=10, prepare_threshold=None) as conn:
            conn.execute("SELECT set_config('statement_timeout', '10s', true)")
            found = conn.execute("SELECT 1 FROM rag.rag_sign_ins WHERE stage = %s LIMIT 1", (os.environ.get("APP_ENV", ""),)).fetchone()
    except psycopg.Error as e:
        raise NotOurIndex(f"postgres_failed_{e.sqlstate or 'connection'}") from None
    if found is None:
        raise NotOurIndex("index_of_another_stage")


def _tables():
    from encoding_library.adapters.dynamo_records import DynamoTables

    names = {"conversations": "CONVERSATION_TABLE", "messages": "MESSAGE_TABLE", "memories": "CUSTOMER_MEMORY_TABLE",
             "instructions": "INSTRUCTIONS_TABLE", "parts": "PARTS_TABLE"}
    return DynamoTables(**{of: os.environ[name] for of, name in names.items() if os.environ.get(name)})


def _dynamodb(seconds: float):
    from botocore.config import Config

    return cloud_module("boto3", "the unified search").client(
        "dynamodb", region_name=os.environ.get("AWS_REGION", "us-east-1"),
        config=Config(connect_timeout=seconds, read_timeout=seconds, retries={"total_max_attempts": 3}))


def _open_text(config, compare: bool):
    from encoding_library.adapters.postgres_text import PostgresText

    limits = {"statement_timeout_ms": int(_compare_seconds() * 1000)} if compare else {}
    return PostgresText.from_dsn(config.postgres_dsn, max_connections=config.postgres_max_connections,
                                 wait_seconds=config.postgres_wait_seconds, idle_seconds=config.postgres_idle_seconds,
                                 max_age_seconds=config.postgres_max_age_seconds, **limits)


def _build(compare: bool):
    from encoding_library.adapters import openai, voyage
    from encoding_library.adapters.dynamo_records import DynamoRecords
    from encoding_library.adapters.dynamo_registry import DynamoRegistry
    from encoding_library.adapters.zilliz import ZillizVectors
    from encoding_library.core import metrics
    from encoding_library.core.config import ConfigError, RagConfig
    from encoding_library.core.net.safe_client import DirectTransport
    from encoding_library.core.rag import Rag

    config = RagConfig.from_env({**os.environ, "RAG_POSTGRES_DSN": _dsn() or ""})
    if (config.text_index, config.vectors, config.records) != ("postgres", "zilliz", "dynamo"):
        raise ConfigError("the engine's stores are RAG_TEXT_INDEX=postgres, RAG_VECTORS=zilliz and RAG_RECORDS=dynamo")
    if compare:
        seconds = _compare_seconds()
        config = config.with_overrides(postgres_max_connections=_compare_parallel(), postgres_wait_seconds=seconds,
                                       vector_timeout_seconds=min(seconds, config.vector_timeout_seconds))
    _quiet_logs()
    metrics.set_sink(metrics.ObservabilitySink(), host=config.metrics_host or "engine")
    dynamodb = _dynamodb(config.aws_timeout_seconds)
    transport = DirectTransport({voyage.NAME: voyage.BASE_URL, openai.NAME: openai.BASE_URL})
    rag = Rag(
        config, text=_open_text(config, compare),
        vectors=ZillizVectors(_client_for, timeout_seconds=config.vector_timeout_seconds, undescribed_model=UNDESCRIBED_MODEL),
        records=DynamoRecords(_tables(), client=dynamodb, kinds=KINDS),
        vendors={} if compare else {voyage.NAME: voyage.VoyageVendor(transport),
                                    openai.NAME: openai.OpenAIVendor(transport)},
        registry=DynamoRegistry(os.environ.get("EMBEDDING_MODEL_REGISTRY_TABLE", "EmbeddingModelRegistry"), client=dynamodb),
        may_embed=lambda partition, kind: False, on_usage=_record_usage)
    for kind in KINDS:
        rag.register_kind(kind)
    return rag


# --- the customer's cluster, model and key ------------------------------------------
def _vector_db():
    from graph import vector_db_endpoints

    module = cloud_module("encoding_library.utils.vector_db", "the unified search")
    vector_db_endpoints.install()
    return module


def _client_for(customer_id: str):
    """The customer's own cluster, the only one the index writes to: get_milvus_client would go on to a platform cluster."""
    vector_db = _vector_db()
    return vector_db._own_client(customer_id, *vector_db.get_zilliz_credentials(customer_id), record_usage=True)


def _has_cluster(customer_id: str) -> bool:
    """Whether they have a cluster of their own."""
    vector_db = _vector_db()
    try:
        vector_db.get_zilliz_credentials(customer_id)
        return True
    except vector_db.VectorDBNotConfigured:
        return False


def _preferences(customer_id: str) -> Mapping[str, Any]:
    from ports.cloud.lazy import boto3

    from encoding_library.core.account_model import MODEL_SETTINGS

    table = boto3.resource("dynamodb", region_name=os.environ.get("AWS_REGION", "us-east-1")).Table(
        os.environ.get("CUSTOMER_PREFERENCES_TABLE", "CustomerPreferences"))
    return table.get_item(Key={"customerId": customer_id}, ProjectionExpression=", ".join(MODEL_SETTINGS)).get("Item") or {}


def _models(customer_id: str) -> list[tuple[str, str]]:
    """(vendor, model) the customer may embed with; the first they have a key for is theirs."""
    from encoding_library.core.account_model import account_models

    return account_models(_preferences(customer_id), os.environ.get("EMBEDDING_DEFAULT_MODELS"))


def _embed_target(customer_id: str, vendor: str, model: str):
    """What a question is embedded with in the model: the customer's own key,
    never a platform key. None without one."""
    from encoding_library.core.types import EmbedTarget
    from encoding_library.utils.vendor_keys import get_customer_embedding_key

    key = get_customer_embedding_key(customer_id, vendor)
    return EmbedTarget(f"{vendor}/{model}", key) if key else None


def _target(customer_id: str):
    """The model the customer's items are embedded with now, and their own key
    for it; None without a key or a cluster of their own."""
    if not _has_cluster(customer_id):
        return None
    for vendor, model in _models(customer_id):
        target = _embed_target(customer_id, vendor, model)
        if target is not None:
            return target
    return None


def _earlier(customer_id: str, spec):
    """core.search.hybrid.EarlierTargets: the key for a model the customer still has vectors of."""
    from encoding_library.core.account_model import VENDORS

    return _embed_target(customer_id, spec.vendor, spec.name) if spec.vendor in VENDORS else None


def _record_usage(customer_id: str, spec, tokens: Optional[int], calls: int, input_type: str) -> None:
    """The question's tokens on the customer's usage, at the model's list price."""
    from encoding_library.utils import usage_tracking
    from encoding_library.utils.embedding_pricing import get_embedding_cost_per_mtok

    vendor, model = spec.vendor.upper(), spec.name

    def record() -> None:
        try:
            rate = get_embedding_cost_per_mtok(vendor, model)
            cost = rate * tokens / 1_000_000 if rate is not None and tokens is not None else None
            usage_tracking.record_embedding_usage(customer_id, vendor, model, tokens, cost, request_count=calls)
        except Exception as e:
            logger.warning("rag_usage_not_recorded code=%s", code_of(e))

    usage_tracking.submit_usage_write(record)


# --- the search --------------------------------------------------------------------
def search(customer_id: str, query: str, *, use: str, kinds: Sequence[str], top_n: int,
           parents: Optional[Sequence[str]] = None, shared: Optional[Shared] = None, only: Optional[Shared] = None,
           floor: Optional[float] = None, default_floor: Optional[float] = None, per_conversation: bool = False,
           keep: Optional[Callable[[Found], bool]] = None, spare: int = 0) -> Answer:
    """The best `top_n` of the customer's items of `kinds`, and of those of
    others that `shared` names. With `only`, nothing but the items it names,
    the customer's own among them. Blocks: call it through graph.off_loop.search. Raises
    SearchFailed.

    `floor` is the least cosine of this call; `default_floor` the use's, where
    RAG_FLOORS sets none for it. `per_conversation` answers a conversation once,
    not once for each of its exchanges. Results that `keep` refuses are left
    out; `spare` more are asked for in their place.

    A search by meaning that failed leaves the answer to the words, and so does
    a model, a key or a cluster of the customer's that cannot be read. When the
    words found nothing the search failed: an empty answer always means no match."""
    from graph import off_loop

    if not (query or "").strip():
        return Answer([])
    rag = _ready(ANSWERS)
    if rag is None:
        raise SearchFailed("not_ready")
    try:
        target, unreadable = _readable_target(customer_id, use)
        answer = _ask(rag, customer_id, query, use=use, kinds=kinds, top_n=top_n, parents=parents, shared=shared, only=only,
                      floor=floor, default_floor=default_floor, per_conversation=per_conversation, keep=keep, spare=spare,
                      target=target, earlier=_earlier)
    except off_loop.SearchOutOfTime:
        raise
    except Exception as e:
        raise SearchFailed(code_of(e)) from None
    if unreadable:
        answer = replace(answer, part_failed=True)
    if answer.part_failed and not answer.found:
        raise SearchFailed(BY_MEANING_FAILED)
    return answer


def _readable_target(customer_id: str, use: str) -> tuple[Any, bool]:
    """(_target(), whether what it is made of could not be read)"""
    from graph import off_loop

    try:
        return _target(customer_id), False
    except off_loop.SearchOutOfTime:
        raise
    except Exception as e:
        count("rag_target_unreadable_total", policy=use, code=code_of(e))
        logger.warning("rag_target_unreadable use=%s code=%s", use, code_of(e))
        return None, True


def _ask(rag, customer_id: str, query: str, *, use, kinds, top_n, target, earlier, embedded=None, parents=None, shared=None,
         only=None, floor=None, default_floor=None, per_conversation=False, keep=None, spare=0) -> Answer:
    result = rag.search([customer_id] if only is None else [], query, kinds=list(kinds), parents=parents, top_n=top_n + spare,
                        policy=_policy(rag.config, use, floor, default_floor, per_conversation),
                        targets={customer_id: target} if target is not None else {}, grants=shared if only is None else only,
                        earlier=earlier, embedded=embedded, searcher=customer_id)
    found = [_found(item, hit) for item, hit in zip(result.items, result.hits)]
    return Answer([one for one in found if keep is None or keep(one)][:top_n], result.mode, result.part_failed)


def _policy(config, use: str, floor: Optional[float], default_floor: Optional[float], per_conversation: bool):
    from encoding_library.core.search.policy import GRANULARITY_PARENT, policy

    return policy(use, config, floor=config.floors.get(use, default_floor) if floor is None else floor,
                  granularity=GRANULARITY_PARENT if per_conversation else None)


def _found(item, hit) -> Found:
    return Found(item.partition, item.kind, item.key, hit.parent, item.title or "", hit.text, item.snippet, item.score,
                 item.match, item.created_at or "", item.meta)


# --- the comparison ------------------------------------------------------------------
@dataclass(frozen=True)
class _Comparing:
    pool: ThreadPoolExecutor
    free: threading.BoundedSemaphore


_comparing: Optional[_Comparing] = None


def _number(variable: str, default: float, least: float) -> float:
    try:
        return max(least, float(os.environ.get(variable, "").strip() or default))
    except ValueError:
        return default


def _compare_seconds() -> float:
    return _number("RAG_COMPARE_SECONDS", 5.0, 0.1)


def _compare_parallel() -> int:
    return int(_number("RAG_COMPARE_PARALLEL", 2, 1))


def _compare_slots() -> _Comparing:
    global _comparing
    with _lock:
        if _comparing is None:
            most = _compare_parallel()
            _comparing = _Comparing(ThreadPoolExecutor(most, thread_name_prefix="rag-compare"),
                                    threading.BoundedSemaphore(most))
        return _comparing


def compare(customer_id: str, query: str, before: Sequence[Before], *, use: str,
            embedded: Mapping[str, Sequence[float]], **asked) -> None:
    """Asks the unified index what was just answered without it, on a thread of
    its own, and counts how the two differ. Returns at once and never raises.
    One that finds every thread busy is left out and counted.

    `before` is the answer, best first. `embedded` holds the question's vectors
    by model (`voyage/voyage-4-large`): a model that is not among them is not
    searched. `asked`: what search() would be given."""
    if not compares(use):
        return
    try:
        slots = _compare_slots()
        if not slots.free.acquire(blocking=False):
            count("rag_compare_total", policy=use, result="skipped", code="")
            return
        try:
            slots.pool.submit(_compare, slots, customer_id, query, list(before), use, dict(embedded), asked)
        except BaseException:
            slots.free.release()
            raise
    except Exception as e:
        logger.warning("rag_compare_not_started code=%s", code_of(e))


def _compare(slots: _Comparing, customer_id: str, query: str, before: list[Before], use: str,
             embedded: dict[str, Sequence[float]], asked: dict) -> None:
    from encoding_library.core.net.time_limit import time_limit

    until = time.monotonic() + _compare_seconds()
    try:
        with time_limit(lambda: until - time.monotonic()):
            _count_differences(_ready(COMPARES), customer_id, query, before, use, embedded, asked)
        count("rag_compare_total", policy=use, result="ok" if time.monotonic() < until else "late", code="")
    except Exception as e:
        count("rag_compare_total", policy=use, result="failed", code=code_of(e))
        logger.warning("rag_compare_failed use=%s code=%s", use, code_of(e))
    finally:
        slots.free.release()


def _count_differences(rag, customer_id: str, query: str, before: list[Before], use: str,
                       embedded: dict[str, Sequence[float]], asked: dict) -> None:
    """rag_compare_hits_total{policy, result} over the results of both:

    kept         in both
    below_floor  only in today's: its cosine is under the floor of its model
    lost         only in today's, for any other reason
    added        only in the new ones

    rag_compare_first_total{policy, result}: the same of today's first result."""
    from encoding_library.core.types import EmbedTarget

    def with_vector(_partition, spec):
        return EmbedTarget(spec.id) if spec.id in embedded else None

    model = next(iter(embedded), None)
    answer = _ask(rag, customer_id, query, use=use, **asked, target=EmbedTarget(model) if model else None,
                  earlier=with_vector, embedded=embedded)
    per_conversation = asked.get("per_conversation", False)
    policy = _policy(rag.config, use, asked.get("floor"), asked.get("default_floor"), per_conversation)
    floors = {spec.name: policy.floor_for(rag.config, spec) for spec in map(rag.spec, embedded)}
    now = {(found.kind, _shown_key(found, per_conversation)) for found in answer.found}
    outcomes = {"kept": 0, "below_floor": 0, "lost": 0}
    for place, hit in enumerate(before):
        if (hit.kind, hit.key) in now:
            outcome = "kept"
        elif hit.cosine is not None and hit.cosine < floors.get(hit.model, 0.0):
            outcome = "below_floor"
        else:
            outcome = "lost"
        outcomes[outcome] += 1
        if place == 0:
            count("rag_compare_first_total", policy=use, result=outcome)
    outcomes["added"] = len(now - {(hit.kind, hit.key) for hit in before})
    for outcome, times in outcomes.items():
        if times:
            count("rag_compare_hits_total", times, policy=use, result=outcome)
    logger.info("rag_compare use=%s mode=%s before=%d %s", use, answer.mode, len(before),
                " ".join(f"{outcome}={times}" for outcome, times in outcomes.items()))


def _shown_key(found: Found, per_conversation: bool) -> str:
    return found.parent if per_conversation and found.kind == CONVERSATION and found.parent else found.key
