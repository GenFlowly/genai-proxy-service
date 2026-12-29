"""The indexer: takes the events of the index-events queue, one to a run, so
that one which waits for its customer's cluster has no other with it.

An event that fails comes again after a wait that grows; after five tries SQS
moves it to the dead letter queue. An event nobody can read goes there without
the waits. Logs and metrics name codes, the kind of event and SQS's own message
id, never a customer or an item.
"""
import logging
import os
import time
from typing import Optional

# Before the library: some of its AWS clients are made when it is imported.
from services import index_aws  # noqa: F401
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.observability import configure_observability, count, setup_logging, track
from encoding_library.utils.usage_tracking import flush_vector_db_ops

from services import index_actions, index_rag
from services.content_logging import default_log_level
from services.index_codes import code_of
from services.index_customers import CustomersOwnFailure
from services.index_events import BadEvent, IndexEvent, parse

setup_logging("encoding-server", level=default_log_level())
configure_observability("encoding-server")
logger = logging.getLogger(__name__)

# The wait before each further try: five tries in about 80 minutes.
RETRY_SECONDS = (60, 240, 960, 3600)
# As EVENTS_MAX_RECEIVES of the queue (encoding-server-cdk/lib/index-data-stack.ts).
MAX_TRIES = len(RETRY_SECONDS) + 1
# Nothing is asked of a vendor after the deadline. An item's vectors are still stored then, by a write that may have to
# make its collection, which is given up after 90 seconds.
SPARE_SECONDS = 100.0

_sqs = None


def _queue():
    global _sqs
    if _sqs is None:
        import boto3

        _sqs = boto3.client("sqs")
    return _sqs


def _send(event: IndexEvent, delay_seconds: int = 0, *, group: Optional[str] = None) -> None:
    # SQS hands out the other groups' events first when one group has many (fair queues).
    _queue().send_message(QueueUrl=os.environ["INDEX_EVENTS_QUEUE_URL"], MessageBody=event.body(),
                          DelaySeconds=delay_seconds, MessageGroupId=group or event.customer_id)


def _whose(error: Exception) -> str:
    """Whose failure it is. That of a customer's own cluster or vendor says
    nothing about the others' events, and must not hide one that does. A
    TimeoutError is the vector store's: no time was left for the cluster."""
    own = isinstance(error, (CustomersOwnFailure, TimeoutError)) or \
        type(error).__module__.partition(".")[0] in ("pymilvus", "grpc")
    return "customer" if own else "service"


def _again_in(record: dict, seconds: int) -> None:
    try:
        _queue().change_message_visibility(QueueUrl=os.environ["INDEX_EVENTS_QUEUE_URL"],
                                           ReceiptHandle=record["receiptHandle"], VisibilityTimeout=seconds)
    except Exception as e:
        # It comes back when the queue's own visibility timeout ends.
        logger.warning("index_event_wait_not_set code=%s", code_of(e))


def _handled(record: dict, deadline: float) -> bool:
    operation = "unreadable"
    tries = int((record.get("attributes") or {}).get("ApproximateReceiveCount") or 1)
    try:
        event = parse(record.get("body"))
        operation = event.event
        index_actions.act(event, _send, deadline)
    except Exception as e:
        logger.warning("index_event_failed operation=%s code=%s try=%s message=%s", operation, code_of(e), tries,
                       record.get("messageId"))
        count("index_events_total", operation=operation, result="failed", code=code_of(e))
        if tries >= MAX_TRIES:
            count("index_events_dead_total", operation=operation, code=code_of(e), source=_whose(e))
        if isinstance(e, TextIndexError):
            index_rag.text_failed()
        _again_in(record, 0 if isinstance(e, BadEvent) else RETRY_SECONDS[min(tries, len(RETRY_SECONDS)) - 1])
        return False
    count("index_events_total", operation=operation, result="done")
    return True


@track("index_events")
def handler(event, context):
    deadline = time.time() + context.get_remaining_time_in_millis() / 1000 - SPARE_SECONDS
    failed = [record["messageId"] for record in event.get("Records") or [] if not _handled(record, deadline)]
    # The process may be frozen from here on: what it counted is written now.
    flush_vector_db_ops()
    return {"batchItemFailures": [{"itemIdentifier": message_id} for message_id in failed]}
