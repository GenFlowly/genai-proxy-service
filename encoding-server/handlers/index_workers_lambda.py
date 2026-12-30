"""The scheduled halves of the write path: sweep() returns the events that failed
and sends what waits to the vendors' batch endpoints, poll() stores what they answered and embeds what has
waited too long, embed() makes the vectors a save could not make at once. With the time it has left the sweep
copies older vectors to the collections by size (services/index_copy.py).

Each is a Lambda of its own that runs one at a time (reserved concurrency 1).
A run ends in time by its deadline; what it leaves is the next one's, and so is
what a killed run had in hand. While the text index is not configured they do
nothing and say so.
"""
import dataclasses
import logging
import time
from typing import Optional

# Before the library: some of its AWS clients are made when it is imported.
from services import index_aws  # noqa: F401
from encoding_library.observability import configure_observability, count, setup_logging, track
from encoding_library.utils.usage_tracking import flush_vector_db_ops

from services import index_copy, index_customers, index_progress, index_rag, index_returns, index_status
from services.content_logging import default_log_level
from services.index_codes import code_of
from services.index_text import NotConfigured

setup_logging("encoding-server", level=default_log_level())
configure_observability("encoding-server")
logger = logging.getLogger(__name__)

# Nothing is asked of a vendor after the deadline. What it has brought by then is stored: up to 600 items, some 30
# seconds, after a write that may have to make its collection, which is given up after 90.
SPARE_SECONDS = 120.0


class WorkerFailed(RuntimeError):
    """A run that ended early; the message is a code. Nothing is lost, the next run goes on."""


def _ended(operation: str, result: str, code: Optional[str] = None) -> None:
    count("index_worker_runs_total", operation=operation, result=result, **({"code": code} if code else {}))
    try:
        index_status.ran(operation, result, code, time.time())
    except Exception as e:
        # The run is what it was. The row still tells of the one before.
        logger.warning("index_worker_run_not_kept operation=%s code=%s", operation, code_of(e))


def _sign_in() -> None:
    """Notes that this stage writes to this database, by which the engine of another stage refuses it."""
    try:
        index_rag.sign_in()
    except Exception as e:
        # The run needs nothing of it.
        logger.warning("index_sign_in_not_kept code=%s", code_of(e))


def _run(operation: str, context, **more) -> dict:
    deadline = time.time() + context.get_remaining_time_in_millis() / 1000 - SPARE_SECONDS
    try:
        rag = index_rag.answering_index()
        _sign_in()
        if operation == "sweep":
            index_returns.run()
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
    if operation == "sweep" and not report.stopped:
        _copy_older(rag, deadline)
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


def _copy_older(rag, deadline: float) -> None:
    """The sweep's own work is done by then, and is what it is."""
    try:
        index_copy.run(rag, deadline)
    except Exception as e:
        count("index_copy_failed_total", code=code_of(e))
        logger.warning("index_copy_failed code=%s", code_of(e))
    finally:
        flush_vector_db_ops()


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
