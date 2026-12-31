"""What the knowledge search shows once, and the conversations a search of
"this conversation" covers."""
import hashlib
import logging
import os
import re
import time
from typing import Optional

import ports
from ports.cloud.lazy import boto3

logger = logging.getLogger(__name__)


CONVERSATION_TABLE_NAME = os.environ.get("CONVERSATION_TABLE", "Conversation")

# BatchGetItem's per-request key limit.
_BATCH_SIZE = 100
_UNPROCESSED_RETRIES = 5

_dynamodb = None


def _resource():
    global _dynamodb
    if _dynamodb is None:
        _dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
    return _dynamodb


def _batch_get(dynamodb, table: str, keys: list[dict], projection: str, names: dict) -> list[dict]:
    items: list[dict] = []
    for start in range(0, len(keys), _BATCH_SIZE):
        request = {table: {"Keys": keys[start:start + _BATCH_SIZE], "ProjectionExpression": projection,
                           "ExpressionAttributeNames": names, "ConsistentRead": True}}
        for attempt in range(_UNPROCESSED_RETRIES + 1):
            response = dynamodb.batch_get_item(RequestItems=request)
            items.extend(response.get("Responses", {}).get(table, []))
            request = response.get("UnprocessedKeys") or {}
            if not request:
                break
            if attempt == _UNPROCESSED_RETRIES:
                raise RuntimeError(f"DynamoDB left keys of {table} unprocessed")
            time.sleep(0.05 * (2 ** attempt))
    return items


_WHITESPACE = re.compile(r"\s+")


def _text_hash(result: dict) -> Optional[str]:
    text = _WHITESPACE.sub(" ", str((result.get("entity") or {}).get("note_value") or "")).strip().lower()
    return hashlib.sha256(text.encode("utf-8")).hexdigest() if text else None


def unique_texts(results: list[dict]) -> list[dict]:
    """One hit per text: a fork's copy of an exchange is indexed under its own
    ids next to the original, so the same chunk can come back twice. The
    best-scoring copy stays, in its place; hits without text are kept."""
    best: dict[str, dict] = {}
    for result in results:
        key = _text_hash(result)
        if key is not None and (key not in best or (result.get("distance") or 0.0) > (best[key].get("distance") or 0.0)):
            best[key] = result
    kept = [result for result in results if (key := _text_hash(result)) is None or best[key] is result]
    if len(kept) < len(results):
        logger.info("Knowledge search: dropped %d hit(s) repeating another hit's text", len(results) - len(kept))
    return kept


def conversation_lineage(customer_id: str, conversation_id: str, dynamodb=None, max_depth: int = 10) -> list[str]:
    """The conversation and the conversations it was forked from, nearest
    first, as far as they are the customer's own (the vector rows of another
    owner's conversation are in that owner's partition anyway)."""
    if dynamodb is None and (store := ports.installed("storage")) is not None:
        return store.conversation_lineage(customer_id, conversation_id)[:max_depth + 1]
    dynamodb = dynamodb or _resource()
    lineage = [conversation_id]
    table = dynamodb.Table(CONVERSATION_TABLE_NAME)
    current = conversation_id
    while len(lineage) <= max_depth:
        row = table.get_item(
            Key={"customerId": customer_id, "conversationId": current},
            ProjectionExpression="#parent",
            ExpressionAttributeNames={"#parent": "parentConversationId"},
        ).get("Item") or {}
        parent = row.get("parentConversationId")
        if not parent or parent in lineage:
            break
        lineage.append(parent)
        current = parent
    return lineage
