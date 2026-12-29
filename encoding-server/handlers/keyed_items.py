"""
Instructions and parts: types whose vectors hold only an item's latest
version. Their chunks are grouped by a key field, and the (id, version) row
in the item's source table is stamped once its vectors are stored, so the
proxy's search keyword-matches only the versions that aren't.

Both live in the instructions collections, told apart by their key fields
(the library's PartProcessor), so a filter on one's key never matches the
other's rows.
"""
import logging
import os
from dataclasses import dataclass
from typing import Any, Iterable

from botocore.exceptions import ClientError

from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.observability import count, describe_error
from encoding_library.utils.vector_db import collection_data_type, customer_filter, earlier_row_ids, escape_filter_value

logger = logging.getLogger()

# How many ids one delete names: as many of the longest stay under the tenant guard's limit for a filter.
IDS_PER_DELETE = 200


@dataclass(frozen=True)
class KeyedType:
    vector_key: str
    id_fields: tuple
    table_env: str
    table_default: str
    table_key: str


KEYED_TYPES = {
    "INSTRUCTION": KeyedType("instruction_key", ("instruction_id", "instructionId"),
                             "INSTRUCTIONS_TABLE", "Instructions", "instructionId"),
    "PART": KeyedType("part_key", ("part_id", "partId"), "PARTS_TABLE", "Parts", "partId"),
}


def _keyed(state: MemoryRequestInternalState):
    """(type, item id, version) of a keyed item, or None for other types."""
    keyed = KEYED_TYPES.get((state.data_type or "").upper())
    if keyed is None:
        return None
    raw_data = state.raw_data or {}
    item_id = next((raw_data.get(f) for f in keyed.id_fields if raw_data.get(f)), None)
    version = raw_data.get("version")
    return keyed, item_id, int(version) if version not in (None, "") else None


def delete_prior_chunks(milvus_client, collection_name: str, state: MemoryRequestInternalState) -> None:
    """Deletes the customer's chunks of the item's earlier versions. A chunk's
    id has its number, not its version, so a version with fewer chunks would
    strand the old tail, and Milvus insert does not upsert. Rows of this version are kept: the
    other batches of the same encode write them concurrently. Without a
    version every prior chunk of the item goes."""
    keyed = _keyed(state)
    if keyed is None:
        return
    kind, item_id, version = keyed
    if not item_id:
        return
    match = f'{kind.vector_key} == "{escape_filter_value(item_id)}"'
    if version is not None:
        match = f"{match} and version < {version}"
    try:
        milvus_client.delete(collection_name=collection_name, filter=customer_filter(state.customer_id, match))
    except Exception as e:
        logger.warning(f"Failed to delete prior chunks of {state.data_type} {item_id}: {describe_error(e)}")


def delete_stored_batch(milvus_client, collection_name: str, customer_id: str, records: list) -> None:
    """Deletes the rows that a batch's records replace, under their ids of now
    and of before: Milvus insert does not upsert, so a batch that is stored
    again would double them. Ids that aren't there are a no-op."""
    ids = [i for r in records for i in (r["id"], *earlier_row_ids(customer_id, r["id"]))]
    for start in range(0, len(ids), IDS_PER_DELETE):
        quoted = ", ".join(f'"{escape_filter_value(i)}"' for i in ids[start:start + IDS_PER_DELETE])
        milvus_client.delete(collection_name=collection_name, filter=customer_filter(customer_id, f"id in [{quoted}]"))


def delete_from_parts_collections(milvus_client, stored_in: str, state: MemoryRequestInternalState) -> None:
    """Deletes a part's chunks, up to the version just stored in `stored_in`,
    from the earlier parts_{model} collections, so a search finds the part
    once. For after the insert: until then they are all a search has of it."""
    keyed = _keyed(state)
    if keyed is None or (state.data_type or "").upper() != "PART":
        return
    kind, item_id, version = keyed
    if not item_id:
        return
    match = f'{kind.vector_key} == "{escape_filter_value(item_id)}"'
    if version is not None:
        match = f"{match} and version <= {version}"
    try:
        for name in milvus_client.list_collections():
            if collection_data_type(name) == "parts" and name != stored_in:
                milvus_client.delete(collection_name=name, filter=customer_filter(state.customer_id, match))
    except Exception as e:
        logger.warning(f"Failed to delete the chunks of {state.data_type} {item_id} in a parts collection: {describe_error(e)}")


def mark_synced(state: MemoryRequestInternalState, milvus_ids: Iterable[Any], dynamodb=None) -> None:
    """Stamps is_synced_with_milvus and milvus_ids on the exact (id, version)
    row that was indexed. The row's text never changes; these are sync
    metadata. A row deleted meanwhile stays deleted. Never raises: the
    vectors are stored either way."""
    keyed = _keyed(state)
    if keyed is None:
        return
    kind, item_id, version = keyed
    if not item_id or version is None:
        logger.warning(f"{state.data_type} id/version missing in raw_data, skipping DDB update")
        return
    try:
        if dynamodb is None:
            import boto3
            dynamodb = boto3.client("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
        ids = [str(mid) for mid in milvus_ids]
        dynamodb.update_item(
            TableName=_table(kind),
            Key={kind.table_key: {"S": item_id}, "version": {"N": str(version)}},
            UpdateExpression="SET is_synced_with_milvus = :val, milvus_ids = :ids",
            ExpressionAttributeValues={":val": {"BOOL": True}, ":ids": {"L": [{"S": mid} for mid in ids]}},
            ConditionExpression=f"attribute_exists({kind.table_key})",
        )
        logger.info(f"Updated DDB for {state.data_type} {item_id} v{version} with {len(ids)} milvus_ids")
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            logger.info(f"{state.data_type} {item_id} v{version} was deleted while it was being stored")
        else:
            count("vector_store_ddb_writeback_failure_total", data_type=state.data_type)
            logger.error(f"Failed to update DDB for {state.data_type}: {describe_error(e)}")
    except Exception as e:
        count("vector_store_ddb_writeback_failure_total", data_type=state.data_type)
        logger.error(f"Failed to update DDB for {state.data_type}: {describe_error(e)}")


def _table(kind: KeyedType) -> str:
    return os.getenv(kind.table_env) or kind.table_default
