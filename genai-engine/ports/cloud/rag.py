"""The unified index of the cloud engine: encoding_library's Rag over Postgres
(the words), each customer's own cluster (the vectors) and DynamoDB (the
records). Every search of the cloud is answered by it, and by nothing else:
POST /search, search_knowledge_base and search_memories, and the MEMORY node's
recall. The engine only reads it: it indexes nothing, and it embeds questions
and the texts a step compares (embed_texts), never an item.

Until its text table has answered once, and while its database is away, a
search fails at once with NOT_READY: nobody who asks waits for a database that
does not answer. It is asked again every CHECK_AGAIN_SECONDS, on a thread, and
what is in the way is logged as rag_not_ready when the server starts and when
it changes. A store that fails is an error of the search: it is never "nothing
found".

Who may see what is the caller's to say: a customer's own partition, and the
items it names by the customer who holds them (Shared).
"""
import functools
import logging
import os
import re
import threading
import time
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Collection, Mapping, NamedTuple, Optional, Sequence
from urllib.parse import urlsplit

from encoding_library.observability import count, gauge
from ports.cloud.lazy import cloud_module

logger = logging.getLogger(__name__)

SEARCH, TOOL, RECALL = "search", "tool", "recall"

CONVERSATION, MEMORY, INSTRUCTION, PART = "conversation", "memory", "instruction", "part"
KINDS = (CONVERSATION, MEMORY, INSTRUCTION, PART)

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
CHECK_AGAIN_SECONDS = 15.0
# How long a connection to the database may take. Someone waits for it.
CONNECT_SECONDS = 3
# The code of a search that was not begun, for the index is not set up or its database is away.
NOT_READY = "not_ready"
# 1 while the search database gives no answer, 0 else, so also while there is none; an alert rule reads it
# (observability/grafana/alerts).
DATABASE_UNREACHABLE = "rag_database_unreachable"
# What the server says of a text index whose table or schema is not there.
TABLE_MISSING = "text_table_missing"
_NO_SUCH_TABLE = frozenset({"postgres_failed_42P01", "postgres_failed_3F000"})
# What the text index says when no connection to the database could be had.
_NO_DATABASE = re.compile(r"postgres_unavailable|postgres_failed(_57P0.|_08...)?")


class _Index:
    """This process's index, and whether its database answers."""

    def __init__(self):
        self._checking = threading.Lock()
        self._starting = threading.Lock()
        self._built: Any = None
        self._again_at: Optional[float] = 0.0
        self._said: Optional[str] = None
        self._thread: Optional[threading.Thread] = None
        # None until the text index has answered, and while its database is away.
        self.rag: Any = None

    def check(self) -> None:
        with self._checking:
            if self.rag is not None or self._again_at is None:
                return
            try:
                if self._built is None:
                    # What the environment lacks it lacks until the next start.
                    self._again_at = None
                    self._built = _build()
                self._again_at = time.monotonic() + CHECK_AGAIN_SECONDS
                self._built.text.version(_NOBODY, CONVERSATION, _NOBODY)
                _require_own_stage(self._built.config.postgres_dsn)
            except Exception as e:
                code = code_of(e)
                self._say(TABLE_MISSING if code in _NO_SUCH_TABLE else code)
                return
            self.rag = self._built
            self._said = None
            logger.warning("rag_ready")

    def ready(self):
        """The Rag, or None; then it is asked for again on a thread, when it is time for it and none runs."""
        if self.rag is None and self._again_at is not None and time.monotonic() >= self._again_at:
            with self._starting:
                if self._thread is None or not self._thread.is_alive():
                    self._thread = threading.Thread(target=self.check, name="rag-check", daemon=True)
                    self._thread.start()
        return self.rag

    def unreachable(self) -> bool:
        """Whether the database gave no answer when it was last asked. False while the stage has none.

        Whoever reads this has it asked again, so that it is known to be back without a search."""
        return self.ready() is None and bool(_NO_DATABASE.fullmatch(self._said or ""))

    def failed(self, error: Exception) -> None:
        """After a search that `error` ended: without a database the ones after it do not wait for one."""
        code = code_of(error)
        if _NO_DATABASE.fullmatch(code):
            self._again_at = time.monotonic() + CHECK_AGAIN_SECONDS
            self.rag = None
            self._say(code)

    def _say(self, code: str) -> None:
        if code != self._said:
            self._said = code
            count("rag_not_ready_total", code=code)
            logger.error("rag_not_ready code=%s: searches fail until this is mended", code)

    def close(self) -> None:
        if self._thread is not None:
            self._thread.join()
        with self._checking:
            if self._built is not None and hasattr(self._built.text, "close"):
                self._built.text.close()


_index = _Index()


def check() -> None:
    """Builds the index and asks its text table for a row, and logs what came
    of it. Blocks: the server runs it on a thread when it starts. Never raises."""
    gauge(DATABASE_UNREACHABLE, lambda: float(_index.unreachable()))
    _index.check()


def reset() -> None:
    """For the tests."""
    global _index
    before, _index = _index, _Index()
    before.close()
    _vendors.cache_clear()
    _tokens.cache_clear()
    _registry.cache_clear()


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
        with psycopg.connect(dsn, connect_timeout=CONNECT_SECONDS, prepare_threshold=None) as conn:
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


def _open_text(config):
    from encoding_library.adapters.postgres_text import PostgresText

    return PostgresText.from_dsn(config.postgres_dsn, connect_timeout=CONNECT_SECONDS,
                                 max_connections=config.postgres_max_connections,
                                 wait_seconds=config.postgres_wait_seconds, idle_seconds=config.postgres_idle_seconds,
                                 max_age_seconds=config.postgres_max_age_seconds)


@functools.lru_cache(maxsize=1)
def _vendors() -> Mapping[str, Any]:
    from encoding_library.adapters import openai, voyage
    from encoding_library.core.net.safe_client import DirectTransport

    transport, tokens = DirectTransport({voyage.NAME: voyage.BASE_URL, openai.NAME: openai.BASE_URL}), _tokens()
    return {voyage.NAME: voyage.VoyageVendor(transport, tokens=tokens), openai.NAME: openai.OpenAIVendor(transport, tokens=tokens)}


@functools.lru_cache(maxsize=1)
def _tokens():
    """How many tokens a text has, counted with the encoding the image has (Dockerfile)."""
    from encoding_library.core.embed.estimate import TokenEstimate

    return TokenEstimate(os.environ.get("RAG_TIKTOKEN_CACHE_DIR") or None)


@functools.lru_cache(maxsize=1)
def _registry():
    from encoding_library.adapters.dynamo_registry import DynamoRegistry
    from encoding_library.core.config import RagConfig

    return DynamoRegistry(os.environ.get("EMBEDDING_MODEL_REGISTRY_TABLE", "EmbeddingModelRegistry"),
                          client=_dynamodb(RagConfig.aws_timeout_from_env()))


def _build():
    from encoding_library.adapters.dynamo_records import DynamoRecords
    from encoding_library.adapters.zilliz import ZillizVectors
    from encoding_library.core import metrics
    from encoding_library.core.config import ConfigError, RagConfig
    from encoding_library.core.rag import Rag

    config = RagConfig.from_env({**os.environ, "RAG_POSTGRES_DSN": _dsn() or ""})
    if (config.text_index, config.vectors, config.records) != ("postgres", "zilliz", "dynamo"):
        raise ConfigError("the engine's stores are RAG_TEXT_INDEX=postgres, RAG_VECTORS=zilliz and RAG_RECORDS=dynamo")
    _quiet_logs()
    metrics.set_sink(metrics.ObservabilitySink(), host=config.metrics_host or "engine")
    rag = Rag(
        config, text=_open_text(config),
        vectors=ZillizVectors(_client_for, timeout_seconds=config.vector_timeout_seconds),
        records=DynamoRecords(_tables(), client=_dynamodb(config.aws_timeout_seconds), kinds=KINDS),
        vendors=_vendors(), registry=_registry(),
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
    return _account_target(customer_id) if _has_cluster(customer_id) else None


def _account_target(customer_id: str):
    """The account's embedding model and their own key for it; None without a key."""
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
    """The tokens on the customer's usage, at the model's list price."""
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


# --- texts outside the index --------------------------------------------------------
class NoKey(Exception):
    """The account has no embedding key of its own."""


def embed_texts(customer_id: str, texts: Sequence[str]) -> tuple[str, Sequence[Sequence[float]]]:
    """(the model's name, a unit vector for each text): texts to compare with
    each other, embedded with the account's model and own key and kept
    nowhere. One over the model's window is cut to it. Blocks: call it through
    graph.off_loop.search. Raises NoKey, or the vendor's EmbeddingError."""
    from encoding_library.core.embed.calls import cut_to
    from encoding_library.core.embed.protocol import INPUT_DOCUMENT
    from graph import off_loop

    target = _account_target(customer_id)
    if target is None:
        raise NoKey()
    spec, tokens = _registry().spec(target.model_id), _tokens()
    cut = [cut_to(text, spec.max_tokens, tokens=tokens) for text in texts]
    off_loop.check()
    try:
        embedded = _vendors()[spec.vendor].embed(cut, spec=spec, key=target.key, input_type=INPUT_DOCUMENT)
    except Exception as e:
        if (answered := getattr(e, "answered", None)) is not None:
            _record_usage(customer_id, spec, answered.tokens, answered.calls, INPUT_DOCUMENT)
        raise
    _record_usage(customer_id, spec, embedded.tokens, embedded.calls, INPUT_DOCUMENT)
    return spec.name, embedded.vectors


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
    index = _index
    rag = index.ready()
    if rag is None:
        raise SearchFailed(NOT_READY)
    try:
        target, unreadable = _readable_target(customer_id, use)
        answer = _ask(rag, customer_id, query, use=use, kinds=kinds, top_n=top_n, parents=parents, shared=shared, only=only,
                      floor=floor, default_floor=default_floor, per_conversation=per_conversation, keep=keep, spare=spare,
                      target=target)
    except off_loop.SearchOutOfTime:
        raise
    except Exception as e:
        index.failed(e)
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


def _ask(rag, customer_id: str, query: str, *, use, kinds, top_n, target, parents=None, shared=None,
         only=None, floor=None, default_floor=None, per_conversation=False, keep=None, spare=0) -> Answer:
    result = rag.search([customer_id] if only is None else [], query, kinds=list(kinds), parents=parents, top_n=top_n + spare,
                        policy=_policy(rag.config, use, floor, default_floor, per_conversation),
                        targets={customer_id: target} if target is not None else {}, grants=shared if only is None else only,
                        earlier=_earlier, searcher=customer_id)
    found = [_found(item, hit) for item, hit in zip(result.items, result.hits)]
    return Answer([one for one in found if keep is None or keep(one)][:top_n], result.mode, result.part_failed)


def _policy(config, use: str, floor: Optional[float], default_floor: Optional[float], per_conversation: bool):
    from encoding_library.core.search.policy import GRANULARITY_PARENT, policy

    return policy(use, config, floor=config.floors.get(use, default_floor) if floor is None else floor,
                  granularity=GRANULARITY_PARENT if per_conversation else None)


def _found(item, hit) -> Found:
    return Found(item.partition, item.kind, item.key, hit.parent, item.title or "", hit.text, item.snippet, item.score,
                 item.match, item.created_at or "", item.meta)
