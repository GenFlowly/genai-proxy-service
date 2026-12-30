"""Dead letters come back by themselves: the sweeper sends an index event that
failed five times to the index-events queue again, once the index answers.

An event waits in the dead letter queue as long again as it was old when it was
last sent, and FIRST_WAIT at least: about six returns, each after twice the
wait. One older than OLDEST is not sent again. It stays for a person, and the
queue's alarm with it, until SQS drops it. So does one nobody can read.
"""
import logging
import os
import time

from encoding_library.observability import count

from services.index_codes import code_of
from services.index_events import BadEvent, parse

logger = logging.getLogger(__name__)

FIRST_WAIT = 6 * 3600.0
OLDEST = 14 * 24 * 3600.0
# How long a run looks, and how long SQS keeps what it was given from being given to it again.
LOOK_SECONDS, HIDDEN_SECONDS = 60.0, 120


def due(occurred: float, sent: float, now: float) -> bool:
    return now - occurred <= OLDEST and now - sent >= max(FIRST_WAIT, sent - occurred)


def _due(message: dict, now: float) -> bool:
    try:
        event = parse(message["Body"])
    except BadEvent:
        return False
    return due(event.occurred_at.timestamp(), int(message["Attributes"]["SentTimestamp"]) / 1000, now)


def send_again() -> int:
    """How many went back. One that is sent and not deleted in time goes twice, which every action takes."""
    import boto3

    sqs, dead = boto3.client("sqs"), os.environ["INDEX_EVENTS_DLQ_URL"]
    now, returned = time.time(), 0
    until = now + LOOK_SECONDS
    while time.time() < until:
        messages = sqs.receive_message(
            QueueUrl=dead, MaxNumberOfMessages=10, WaitTimeSeconds=1, VisibilityTimeout=HIDDEN_SECONDS,
            MessageSystemAttributeNames=["SentTimestamp"]).get("Messages") or []
        if not messages:
            break
        for message in messages:
            if _due(message, now):
                sqs.send_message(QueueUrl=os.environ["INDEX_EVENTS_QUEUE_URL"], MessageBody=message["Body"],
                                 MessageGroupId=parse(message["Body"]).customer_id)
                sqs.delete_message(QueueUrl=dead, ReceiptHandle=message["ReceiptHandle"])
                returned += 1
    return returned


def run() -> None:
    """send_again() for the sweeper, whose own work needs nothing of it."""
    try:
        returned = send_again()
    except Exception as e:
        logger.warning("index_events_not_returned code=%s", code_of(e))
        count("index_events_return_failed_total", code=code_of(e))
        return
    if returned:
        logger.info("index_events_returned events=%d", returned)
        count("index_events_returned_total", returned)
