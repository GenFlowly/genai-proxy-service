"""The unified index of the Lambdas: encoding_library's Rag over Postgres (the
words), each customer's own cluster (the vectors) and DynamoDB (the records,
the queue and the jobs).

One per process, made on first use and kept: it holds the one connection to
Postgres and what was already made of an item too long for one call.
"""
import logging
import os
from typing import Optional

# It gives its logs a level when it is imported; they get theirs below.
import pymilvus  # noqa: F401
from encoding_library.adapters import openai, voyage
from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.dynamo_records import DynamoRecords, DynamoTables
from encoding_library.adapters.dynamo_registry import DynamoRegistry
from encoding_library.adapters.openai_batch import OpenAIBatch
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.core import metrics
from encoding_library.core.config import RagConfig
from encoding_library.core.embed.estimate import TokenEstimate
from encoding_library.core.net.safe_client import DirectTransport
from encoding_library.core.pipeline.stores import Hold
from encoding_library.core.rag import Rag
from encoding_library.observability import count

from services import index_customers, index_text
from services.index_events import KINDS

logger = logging.getLogger(__name__)
# What these log names a vendor's files and jobs (each URL), a customer, or the filter of a refused call with its
# item keys. Their failures are counted here by code.
for _name, _level in (("httpx", logging.WARNING), ("pymilvus", logging.CRITICAL),
                      ("pymilvus.milvus_client", logging.CRITICAL), ("pymilvus.bulk_writer", logging.CRITICAL),
                      ("encoding_library.utils.vector_db", logging.CRITICAL),
                      ("encoding_library.utils.platform_vector_db", logging.CRITICAL)):
    logging.getLogger(_name).setLevel(_level)

# A customer's holds in a row that are long: the first eight take six hours, or more than a day when each try is paid
# for. It is said again after so many more, about once a day.
LONG_HOLD, LONG_HOLD_AGAIN = 9, 24

_rag: Optional[Rag] = None
# Where its text is.
_dsn = ""
_text_failed = False
# A customer no row belongs to.
_NOBODY = "-"


def _transport():
    return DirectTransport({voyage.NAME: voyage.BASE_URL, openai.NAME: openai.BASE_URL})


class WatchedPending(DynamoPending):
    """The queue. It says when a customer's items have waited for long: a
    cluster or a key that is dead for good fails no item, and stops none."""

    def hold(self, partition: str, hold: Optional[Hold]) -> None:
        super().hold(partition, hold)
        # The hold of a model whose batches are off has no code, and an alarm of its own.
        if hold is not None and hold.code and hold.waits >= LONG_HOLD and (hold.waits - LONG_HOLD) % LONG_HOLD_AGAIN == 0:
            count("index_long_holds_total", code=hold.code)
            logger.warning("index_long_hold code=%s waits=%d", hold.code, hold.waits)


def _tables() -> DynamoTables:
    names = {"conversations": "CONVERSATION_TABLE", "messages": "MESSAGE_TABLE", "memories": "CUSTOMER_MEMORY_TABLE",
             "instructions": "INSTRUCTIONS_TABLE", "parts": "PARTS_TABLE"}
    return DynamoTables(**{field: os.environ[name] for field, name in names.items() if os.environ.get(name)})


def _load_config() -> RagConfig:
    global _dsn
    config = index_text.load_config()
    _dsn = config.postgres_dsn
    return config


def _build() -> Rag:
    config = _load_config()
    metrics.set_sink(metrics.ObservabilitySink(), host=config.metrics_host)
    transport, tokens = _transport(), TokenEstimate(config.tiktoken_cache_dir)
    queue = os.environ["EMBEDDING_QUEUE_TABLE"]
    rag = Rag(
        config, text=index_text.open_text(config), vectors=index_customers.CustomerVectors(config.vector_timeout_seconds),
        records=DynamoRecords(_tables()), pending=WatchedPending(queue), jobs=DynamoJobs(queue),
        vendors={
            voyage.NAME: voyage.VoyageVendor(transport, batch=VoyageBatch(transport, tokens=tokens), tokens=tokens),
            openai.NAME: openai.OpenAIVendor(transport, batch=OpenAIBatch(transport)),
        },
        registry=DynamoRegistry(os.environ.get("EMBEDDING_MODEL_REGISTRY_TABLE", "EmbeddingModelRegistry")),
        may_embed=index_customers.may_embed, on_usage=index_customers.record_usage)
    for kind in KINDS:
        rag.register_kind(kind)
    rag.validate()
    return rag


def index() -> Rag:
    """This process's index. index_text.NotConfigured while the secret has no value."""
    global _rag, _text_failed
    if _rag is None:
        _rag = _build()
    elif _text_failed:
        # Only the connection is new: what was already made of long items stays.
        text = index_text.open_text(_load_config())
        _rag.text.close()
        _rag.text = text
    _text_failed = False
    return _rag


def text_failed() -> None:
    """The next index() reads the secret again, which may hold a new password, and connects anew."""
    global _text_failed
    _text_failed = True


def answering_index() -> Rag:
    """index(), once Postgres answered: a pass over many items is not begun without it."""
    try:
        index().text.version(_NOBODY, KINDS[0], _NOBODY)
    except TextIndexError:
        text_failed()
        index().text.version(_NOBODY, KINDS[0], _NOBODY)
    return index()


def sign_in(who: str) -> Optional[float]:
    """Tells the deploy that this process reaches the text index (index_text.sign_in)."""
    return index_text.sign_in(_dsn, who)
