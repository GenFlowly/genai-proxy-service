import logging
import re
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from encoding_library.observability import count
from encoding_library.utils.vector_db import (
    VECTORS_BY_SIZE,
    VectorDBNotConfigured,
    collection_data_type,
    customer_filter,
    is_platform_client,
)

from graph.vector_db_endpoints import clients_for_delete as get_milvus_clients_for_delete
from ports.cloud import vectors as cloud_vectors

import service_auth

logger = logging.getLogger(__name__)


# Customer ids are generated ids; anything else could widen the legacy
# '{customer_id}_' collection prefix to other tenants' collections.
CUSTOMER_ID_PATTERN = re.compile(r"[A-Za-z0-9-]{1,64}")

# Every route here is a plain `def`, not `async def`: their Milvus and DynamoDB
# calls are blocking, and FastAPI runs a plain `def` in its threadpool. On the
# event loop they would freeze the whole server for as long as they take.
router = APIRouter()


class DeleteNoteVectorsRequest(BaseModel):
    customer_id: str
    note_key: str


class DeleteMemoryVectorsRequest(BaseModel):
    customer_id: str
    memory_key: str


class DeleteInstructionVectorsRequest(BaseModel):
    customer_id: str
    instruction_key: str


class DeletePartVectorsRequest(BaseModel):
    customer_id: str
    part_key: str


class DeleteConversationVectorsRequest(BaseModel):
    customer_id: str
    conversation_key: str


class DeleteCustomerVectorsRequest(BaseModel):
    customer_id: str
    # Only this data type's collections (e.g. "conversation" for "Delete
    # indexed chats"); None = every type, for account deletion.
    data_type: Optional[str] = None


def _scoped_deletes(client, customer_id: str, type_token: str, key_field: str, key: str):
    """Yields (collection_name, filter) for one item, in the order a delete
    must take them: the shared '{type}_{model}' collections that can hold the
    type (rows scoped by the customer_id partition key); on the customer's own
    cluster any legacy per-customer '{customer_id}_{type}*' collections
    (single-tenant by naming, no customer_id field); then the collections by
    size, which rows of the first ones are copied to. A platform cluster never
    holds legacy collections."""
    platform = is_platform_client(client)
    of_item = f'{key_field} == "{cloud_vectors.escaped(key)}"'
    names = client.list_collections()
    for name in names:
        if type_token in cloud_vectors.data_types_in(collection_data_type(name)):
            yield name, customer_filter(customer_id, of_item)
        elif not platform and name.startswith(f"{customer_id}_{type_token}"):
            yield name, of_item
    entries = cloud_vectors.entries_of(type_token, key)
    if entries is not None:
        for name in cloud_vectors.by_size(client, names):
            yield name, customer_filter(customer_id, entries)


def _delete_item_vectors(customer_id: str, type_token: str, key_field: str, key: str) -> dict:
    """Deletes one item's rows from every collection that can hold its type on
    every cluster that may hold the customer's vectors (their own and the
    platform cluster they're assigned to). Returns the deleted count per
    collection."""
    deleted_counts: dict[str, int] = {}
    for client in get_milvus_clients_for_delete(customer_id):
        for collection_name, scoped in _scoped_deletes(client, customer_id, type_token, key_field, key):
            result = client.delete(collection_name=collection_name, filter=scoped)
            # MilvusClient.delete returns {'delete_count': n} (dict-like)
            delete_count = result.get("delete_count", 0) if hasattr(result, "get") else 0
            deleted_counts[collection_name] = deleted_counts.get(collection_name, 0) + delete_count
    return deleted_counts


@router.post("/delete-note-vectors")
def delete_note_vectors(req: DeleteNoteVectorsRequest, request: Request):
    """
    Hard-delete every vector chunk of a note from the vector DB: the shared
    'notes_{model}' collections (scoped to the customer's rows) plus any
    not-yet-migrated legacy '{customer_id}_notes*' collections, on the
    customer's own cluster and on their platform cluster. No app has notes any
    more; the proxy calls this only to finish a note's deletion that is still open.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.note_key:
        raise HTTPException(status_code=400, detail="customer_id and note_key are required")

    logger.info("Deleting note vectors — customer=%s note_key=%s", req.customer_id, req.note_key)

    try:
        deleted_counts = _delete_item_vectors(req.customer_id, "notes", "note_key", req.note_key)
        for collection_name, delete_count in deleted_counts.items():
            logger.info(
                "Deleted %s vectors for note_key=%s from collection '%s'",
                delete_count, req.note_key, collection_name,
            )

        if not deleted_counts:
            logger.info("No note collections found for customer %s; nothing to delete", req.customer_id)

        return {"status": "success", "deleted": deleted_counts}
    except VectorDBNotConfigured:
        # No vector DB means nothing was ever stored — deletion is a no-op.
        logger.info("No vector DB configured for customer %s; nothing to delete", req.customer_id)
        return {"status": "success", "deleted": {}}
    except Exception as e:
        logger.error("Failed to delete note vectors for customer=%s note_key=%s: %s",
                     req.customer_id, req.note_key, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to delete note vectors")


@router.post("/delete-memory-vectors")
def delete_memory_vectors(req: DeleteMemoryVectorsRequest, request: Request):
    """
    Hard-delete every vector chunk of a user memory from the vector DB: the
    shared 'memory_{model}' and 'rag_vectors_{size}' collections (scoped to the
    customer's rows) plus any not-yet-migrated legacy '{customer_id}_memory*' collections, on the
    customer's own cluster and on their platform cluster.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.memory_key:
        raise HTTPException(status_code=400, detail="customer_id and memory_key are required")

    logger.info("Deleting memory vectors — customer=%s memory_key=%s", req.customer_id, req.memory_key)

    try:
        deleted_counts = _delete_item_vectors(req.customer_id, "memory", "memory_key", req.memory_key)
        for collection_name, delete_count in deleted_counts.items():
            logger.info(
                "Deleted %s vectors for memory_key=%s from collection '%s'",
                delete_count, req.memory_key, collection_name,
            )

        if not deleted_counts:
            logger.info("No memory collections found for customer %s; nothing to delete", req.customer_id)

        return {"status": "success", "deleted": deleted_counts}
    except VectorDBNotConfigured:
        logger.info("No vector DB configured for customer %s; nothing to delete", req.customer_id)
        return {"status": "success", "deleted": {}}
    except Exception as e:
        logger.error("Failed to delete memory vectors for customer=%s memory_key=%s: %s",
                     req.customer_id, req.memory_key, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to delete memory vectors")


@router.post("/delete-instruction-vectors")
def delete_instruction_vectors(req: DeleteInstructionVectorsRequest, request: Request):
    """
    Hard-delete every vector chunk of an instruction from the vector DB: the
    shared 'instructions_{model}' and 'rag_vectors_{size}' collections (scoped to the customer's rows)
    plus any not-yet-migrated legacy '{customer_id}_instructions*' collections,
    on the customer's own cluster and on their platform cluster.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.instruction_key:
        raise HTTPException(status_code=400, detail="customer_id and instruction_key are required")

    logger.info("Deleting instruction vectors — customer=%s instruction_key=%s",
                req.customer_id, req.instruction_key)

    try:
        deleted_counts = _delete_item_vectors(req.customer_id, "instructions", "instruction_key", req.instruction_key)
        for collection_name, delete_count in deleted_counts.items():
            logger.info(
                "Deleted %s vectors for instruction_key=%s from collection '%s'",
                delete_count, req.instruction_key, collection_name,
            )

        if not deleted_counts:
            logger.info("No instruction collections found for customer %s; nothing to delete", req.customer_id)

        return {"status": "success", "deleted": deleted_counts}
    except VectorDBNotConfigured:
        logger.info("No vector DB configured for customer %s; nothing to delete", req.customer_id)
        return {"status": "success", "deleted": {}}
    except Exception as e:
        logger.error("Failed to delete instruction vectors for customer=%s instruction_key=%s: %s",
                     req.customer_id, req.instruction_key, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to delete instruction vectors")


@router.post("/delete-part-vectors")
def delete_part_vectors(req: DeletePartVectorsRequest, request: Request):
    """
    Hard-delete every vector chunk of a part from the shared
    'instructions_{model}' collections, where the parts' rows live, and any
    earlier 'parts_{model}' ones, and the 'rag_vectors_{size}' ones, scoped to the customer's rows, on the
    customer's own cluster and on their platform cluster.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.part_key:
        raise HTTPException(status_code=400, detail="customer_id and part_key are required")

    logger.info("Deleting part vectors — customer=%s part_key=%s", req.customer_id, req.part_key)

    try:
        deleted_counts = _delete_item_vectors(req.customer_id, "parts", "part_key", req.part_key)
        for collection_name, delete_count in deleted_counts.items():
            logger.info(
                "Deleted %s vectors for part_key=%s from collection '%s'",
                delete_count, req.part_key, collection_name,
            )

        if not deleted_counts:
            logger.info("No collections with parts found for customer %s; nothing to delete", req.customer_id)

        return {"status": "success", "deleted": deleted_counts}
    except VectorDBNotConfigured:
        logger.info("No vector DB configured for customer %s; nothing to delete", req.customer_id)
        return {"status": "success", "deleted": {}}
    except Exception as e:
        logger.error("Failed to delete part vectors for customer=%s part_key=%s: %s",
                     req.customer_id, req.part_key, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to delete part vectors")


@router.post("/delete-conversation-vectors")
def delete_conversation_vectors(req: DeleteConversationVectorsRequest, request: Request):
    """
    Hard-delete every vector chunk of one conversation from the vector DB: the
    shared 'conversation_{model}' and 'rag_vectors_{size}' collections (scoped to the customer's rows)
    plus any not-yet-migrated legacy '{customer_id}_conversation*' collections,
    on the customer's own cluster and on their platform cluster. Raises on
    failure so the caller retries.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.conversation_key:
        raise HTTPException(status_code=400, detail="customer_id and conversation_key are required")

    logger.info("Deleting conversation vectors — customer=%s conversation_key=%s", req.customer_id, req.conversation_key)

    try:
        deleted_counts = _delete_item_vectors(req.customer_id, "conversation", "conversation_key", req.conversation_key)

        logger.info(
            "Deleted %s vectors of conversation_key=%s from %s collection(s)",
            sum(deleted_counts.values()), req.conversation_key, len(deleted_counts),
        )
        return {"status": "success", "deleted": deleted_counts}
    except VectorDBNotConfigured:
        logger.info("No vector DB configured for customer %s; nothing to delete", req.customer_id)
        return {"status": "success", "deleted": {}}
    except Exception as e:
        logger.error("Failed to delete conversation vectors for customer=%s conversation_key=%s: %s",
                     req.customer_id, req.conversation_key, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to delete conversation vectors")


@router.post("/delete-customer-vectors")
def delete_customer_vectors(req: DeleteCustomerVectorsRequest, request: Request):
    """
    Hard-delete every vector a customer owns, for account deletion: their
    rows in each shared '{type}_{model}' and then each 'rag_vectors_{size}'
    collection on their own cluster and on the platform cluster they're assigned to, and the legacy per-customer
    '{customer_id}_*' collections on their own cluster, which hold nobody
    else's rows and are dropped. data_type narrows both to one type's rows. Raises
    on any failure so the caller retries; a customer with no vector DB has
    nothing to delete.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not CUSTOMER_ID_PATTERN.fullmatch(req.customer_id):
        raise HTTPException(status_code=400, detail="A valid customer_id is required")

    logger.info("Deleting all vectors — customer=%s data_type=%s", req.customer_id, req.data_type or "all")

    try:
        legacy_prefix = f"{req.customer_id}_{req.data_type or ''}"
        deleted: dict[str, int] = {}
        dropped: list[str] = []
        for client in get_milvus_clients_for_delete(req.customer_id):
            platform = is_platform_client(client)
            names = client.list_collections()
            scoped: list[tuple[str, Optional[str]]] = []
            for collection_name in names:
                collection_type = collection_data_type(collection_name)
                if collection_type == VECTORS_BY_SIZE:
                    continue
                if collection_type is not None:
                    if req.data_type and req.data_type not in cloud_vectors.data_types_in(collection_type):
                        continue
                    rows = cloud_vectors.rows_of(collection_type, req.data_type) if req.data_type else None
                    scoped.append((collection_name, rows))
                elif not platform and collection_name.startswith(legacy_prefix):
                    client.drop_collection(collection_name=collection_name)
                    dropped.append(collection_name)
            entries = cloud_vectors.entries_of(req.data_type) if req.data_type else None
            if entries is not None or not req.data_type:
                scoped += [(collection_name, entries) for collection_name in cloud_vectors.by_size(client, names)]
            for collection_name, rows in scoped:
                result = client.delete(collection_name=collection_name, filter=customer_filter(req.customer_id, rows))
                count_deleted = result.get("delete_count", 0) if hasattr(result, "get") else 0
                deleted[collection_name] = deleted.get(collection_name, 0) + count_deleted

        logger.info(
            "Deleted %s vectors from %s shared collections and dropped %s legacy collections for customer %s",
            sum(deleted.values()), len(deleted), len(dropped), req.customer_id,
        )
        count("vector_purge_customer_total", status="success")
        return {"status": "success", "deleted": deleted, "dropped": dropped}
    except VectorDBNotConfigured:
        logger.info("No vector DB configured for customer %s; nothing to delete", req.customer_id)
        count("vector_purge_customer_total", status="not_configured")
        return {"status": "success", "deleted": {}, "dropped": []}
    except Exception as e:
        logger.error("Failed to delete all vectors for customer=%s: %s", req.customer_id, e, exc_info=True)
        count("vector_purge_customer_total", status="failure")
        raise HTTPException(status_code=500, detail="Failed to delete customer vectors")
