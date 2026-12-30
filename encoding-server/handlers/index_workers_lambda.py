"""The scheduled halves of the write path: sweep() sends what waits to the
vendors' batch endpoints, poll() stores what they answered and embeds what has
waited too long, embed() makes the vectors a save could not make at once.

Each is a Lambda of its own that runs one at a time (reserved concurrency 1).
A run ends in time by its deadline; what it leaves is the next one's, and so is
what a killed run had in hand. While the text index is not configured they do
nothing and say so.
"""
import dataclasses
import logging
import os
import time
from datetime import datetime, timezone
from typing import Optional

# Before the library: some of its AWS clients are made when it is imported.
from services import index_aws  # noqa: F401
from encoding_library.observability import configure_observability, count, setup_logging, track
from encoding_library.utils.usage_tracking import flush_vector_db_ops

from services import index_customers, index_progress, index_rag, index_status, index_text
from services.content_logging import default_log_level
from services.index_codes import code_of
from services.index_events import SIGN_IN, IndexEvent
from services.index_text import NotConfigured

setup_logging("encoding-server", level=default_log_level())
configure_observability("encoding-server")
logger = logging.getLogger(__name__)

# Nothing is asked of a vendor after the deadline. What it has brought by then is stored: up to 600 items, some 30
# seconds, after a write that may have to make its collection, which is given up after 90.
SPARE_SECONDS = 120.0
# The deploy believes a sign-in for two hours (genai-engine/deploy/index_switch.py).
INDEXER_SIGNS_IN_SECONDS = 30 * 60.0


class WorkerFailed(RuntimeError):
    """A run that ended early; the message is a code. Nothing is lost, the next run goes on."""


def _ended(operation: str, result: str, code: Optional[str] = None) -> None:
    count("index_worker_runs_total", operation=operation, result=result, **({"code": code} if code else {}))
    try:
        index_status.ran(operation, result, code, time.time())
    except Exception as e:
        # The run is what it was. The row still tells of the one before.
        logger.warning("index_worker_run_not_kept operation=%s code=%s", operation, code_of(e))


def _send_sign_in() -> None:
    import boto3

    boto3.client("sqs").send_message(
        QueueUrl=os.environ["INDEX_EVENTS_QUEUE_URL"], MessageGroupId=SIGN_IN,
        MessageBody=IndexEvent(SIGN_IN, "", datetime.now(timezone.utc)).body())


def _sign_in(operation: str) -> None:
    """Notes that this stage's workers reach the text index. The one that runs
    most often also has the indexer do so, over the queue."""
    try:
        indexer = index_rag.sign_in(index_text.WORKER)
        if operation == "embed_pending" and (indexer is None or indexer > INDEXER_SIGNS_IN_SECONDS):
            _send_sign_in()
    except Exception as e:
        # The run needs nothing of it. A stage whose index is not in use yet stays so.
        logger.warning("index_sign_in_not_kept code=%s", code_of(e))


def _run(operation: str, context, **more) -> dict:
    deadline = time.time() + context.get_remaining_time_in_millis() / 1000 - SPARE_SECONDS
    try:
        rag = index_rag.answering_index()
        _sign_in(operation)
        report = getattr(rag, operation)(targets=index_customers.target, deadline=deadline, **more)
    except NotConfigured as e:
        logger.warning("index_worker_skipped operation=%s code=%s", operation, code_of(e))
        _ended(operation, "not_configured")
        return {"result": "not_configured"}
    except Exception as e:
        _ended(operation, "failed", code_of(e))
        raise WorkerFailed(code_of(e)) from None
    finally:
        flush_vector_db_ops()
    counts = dataclasses.asdict(report)
    logger.info("index_worker operation=%s report=%s", operation, counts)
    _ended(operation, "stopped" if report.stopped else "done")
    return {"result": "done", **counts}


def _count_unattended() -> None:
    """Deletions of customers that are open, and that the proxy does not send again."""
    try:
        left = index_progress.unattended(time.time())
    except Exception as e:
        logger.warning("index_deletions_not_counted code=%s", code_of(e))
        return
    if left:
        logger.warning("index_deletions_unattended deletions=%d", left)
        count("index_deletions_unattended_total", left)


@track("index_sweep")
def sweep(event, context):
    _count_unattended()
    return _run("sweep", context)


@track("index_poll")
def poll(event, context):
    # A customer who changed the vendor has jobs left that only the key of the former one can delete.
    return _run("poll", context, former_targets=lambda customer_id: index_customers.stored_targets(customer_id)[0])


@track("index_embed")
def embed(event, context):
    return _run("embed_pending", context)
