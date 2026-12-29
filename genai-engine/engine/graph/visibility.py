"""Knowledge-search hits the customer can still see.

A chunk can outlive its source in the vector DB: a delete that hasn't
reached the customer's cluster yet, or rows from before deletes were
permanent (archived conversations, soft-deleted notes). So every
conversation and note hit is checked against its DynamoDB row, the source
of truth, before it can reach a prompt. Email has no source table: the
customer's own partition of the index is all there is of it. A hit of any
other type can't be checked and is dropped.
"""
import hashlib
import logging
import os
import re
import time
from typing import Optional

import ports
from ports.cloud.lazy import boto3

logger = logging.getLogger(__name__)


def collection_data_type(name: str):
    from ports.cloud.lazy import cloud_module

    return cloud_module("encoding_library.utils.vector_db", "knowledge search").collection_data_type(name)

CONVERSATION_TABLE_NAME = os.environ.get("CONVERSATION_TABLE", "Conversation")
NOTES_TABLE_NAME = os.environ.get("CUSTOMER_NOTES_TABLE", "CustomerNotes")

# The types whose hits need no row (see above). Every other type needs a check in visible_results.
_WITHOUT_A_ROW = frozenset({"email"})

# BatchGetItem's per-request key limit.
_BATCH_SIZE = 100
_UNPROCESSED_RETRIES = 5

_dynamodb = None


def _resource():
    global _dynamodb
    if _dynamodb is None:
        _dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
    return _dynamodb


def _source_key(result: dict) -> tuple[Optional[str], Optional[str]]:
    """(data type, source key) of a hit, from its collection and stored fields."""
    data_type = collection_data_type(result.get("source_collection") or "")
    entity = result.get("entity") or {}
    if data_type == "conversation":
        return data_type, entity.get("conversation_key")
    if data_type == "notes":
        return data_type, entity.get("note_key")
    return data_type, None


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


def _visible_conversations(dynamodb, customer_id: str, keys: set[str]) -> dict[str, str]:
    """Visible conversation ids and their titles ("" when untitled)."""
    if not keys:
        return {}
    rows = _batch_get(
        dynamodb, CONVERSATION_TABLE_NAME,
        [{"customerId": customer_id, "conversationId": key} for key in sorted(keys)],
        "#id, #archived, #title", {"#id": "conversationId", "#archived": "archivedAt", "#title": "title"},
    )
    return {row["conversationId"]: row.get("title") or "" for row in rows if not row.get("archivedAt")}


def _visible_notes(dynamodb, customer_id: str, keys: set[str]) -> set[str]:
    if not keys:
        return set()
    rows = _batch_get(
        dynamodb, NOTES_TABLE_NAME,
        [{"customerId": customer_id, "noteKey": key} for key in sorted(keys)],
        "#key, #deleted", {"#key": "noteKey", "#deleted": "is_delete"},
    )
    return {row["noteKey"] for row in rows if row.get("is_delete") is not True}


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
        if key is not None and (key not in best or result.get("distance", 0.0) > best[key].get("distance", 0.0)):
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


def visible_results(customer_id: str, results: list[dict], dynamodb=None) -> list[dict]:
    """The hits whose conversation or note still exists, belongs to the
    customer and isn't archived or soft-deleted, one per text (unique_texts).
    A hit without its key, or of a type there is no check for, is dropped.
    Raises when DynamoDB can't answer, so nothing unchecked is
    returned.

    A conversation hit comes back with its conversation's title as
    "conversation_title" (its chunks carry none), read in the same request,
    so a citation of it can be named."""
    results = unique_texts(results)
    if dynamodb is None and (store := ports.installed("storage")) is not None:
        return store.visible_results(customer_id, results)
    typed = [(result, *_source_key(result)) for result in results]
    if all(data_type in _WITHOUT_A_ROW for _, data_type, _ in typed):
        return results
    conversation_keys = {key for _, data_type, key in typed if data_type == "conversation" and key}
    note_keys = {key for _, data_type, key in typed if data_type == "notes" and key}

    dynamodb = dynamodb or _resource()
    visible = {
        "conversation": _visible_conversations(dynamodb, customer_id, conversation_keys),
        "notes": _visible_notes(dynamodb, customer_id, note_keys),
    }
    titles = visible["conversation"]
    kept = [
        {**result, "conversation_title": titles[key]} if data_type == "conversation" and titles[key] else result
        for result, data_type, key in typed
        if data_type in _WITHOUT_A_ROW or key in visible.get(data_type, ())
    ]
    if len(kept) < len(results):
        logger.info(
            "Knowledge search: dropped %d hit(s) of deleted or archived items (customer=%s)",
            len(results) - len(kept), customer_id,
        )
    return kept
