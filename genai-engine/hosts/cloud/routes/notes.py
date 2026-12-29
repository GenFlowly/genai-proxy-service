import logging
import re
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from encoding_library.observability import count
from encoding_library.utils.model_registry import build_collection_description, resolve_model
from encoding_library.utils.paygo import LimitReached
from encoding_library.utils.vector_db import (
    CUSTOMER_ID_MAX_LENGTH,
    VectorDBNotConfigured,
    add_customer_id_field,
    collection_data_type,
    customer_filter,
    ensure_collection,
    get_milvus_client,
    is_platform_client,
    shared_collection_name,
)

from graph.vector_db_endpoints import clients_for_delete as get_milvus_clients_for_delete
from ports.cloud import vectors as cloud_vectors

import service_auth
from routes.paygo_refusals import refusal_response

logger = logging.getLogger(__name__)


def _encode_model(customer_id: str, model_type: Optional[str], model_name: Optional[str]) -> tuple:
    """The (model_type, model_name) an encode runs on: resolve_model, then
    for a customer on platform keys a key's locked model
    (vendor_keys.effective_embedding_model), so the vectors and their
    collection match the key. A failed read keeps the model asked for; the
    key resolution then reports the problem."""
    from encoding_library.utils.vendor_keys import effective_embedding_model

    resolved = resolve_model(model_type, model_name)
    try:
        return effective_embedding_model(customer_id, *resolved)
    except Exception as e:
        logger.warning("Embedding model lock not read for customer=%s (%s)", customer_id, type(e).__name__)
        return resolved


# Customer ids are generated ids; anything else could widen the legacy
# '{customer_id}_' collection prefix to other tenants' collections.
CUSTOMER_ID_PATTERN = re.compile(r"[A-Za-z0-9-]{1,64}")

# Every route here is a plain `def`, not `async def`: their Milvus, embedding
# and DynamoDB calls are all blocking, and FastAPI runs a plain `def` in its
# threadpool. As `async def` they ran on the event loop and froze the whole
# server for as long as they took — /health timed out and every streaming run
# stalled while a burst of /encode-memory calls waited on Milvus flushes.
router = APIRouter()


class DeleteNoteVectorsRequest(BaseModel):
    customer_id: str
    note_key: str


class DeleteMemoryVectorsRequest(BaseModel):
    customer_id: str
    memory_key: str


class EncodeMemoryRequest(BaseModel):
    customer_id: str
    memory_key: str
    memory_value: str
    title: str = ""
    client: str = "memory"
    created_at: str = ""
    model_type: Optional[str] = None
    model_name: Optional[str] = None


class EncodeConversationRequest(BaseModel):
    customer_id: str
    conversation_key: str
    message_key: str
    text: str
    title: str = ""
    client: str = "web"
    created_at: str = ""
    model_type: Optional[str] = None
    model_name: Optional[str] = None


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


def _escape_filter_value(value: str) -> str:
    """Escape a string for safe interpolation into a Milvus filter expression."""
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _tenant_scoped_collections(client, customer_id: str, type_token: str, legacy_prefix: str):
    """Yield (collection_name, filter_scope) pairs a tenant's delete must sweep:
    shared '{type}_{model}' collections that can hold the type (rows scoped by
    the customer_id partition key) plus, on the customer's own cluster, any legacy
    per-customer '{legacy_prefix}*' collections (single-tenant by naming, no
    customer_id field — remove this branch once they are migrated and
    dropped). A platform cluster never holds legacy collections."""
    platform = is_platform_client(client)
    for collection_name in client.list_collections():
        if type_token in cloud_vectors.data_types_in(collection_data_type(collection_name)):
            yield collection_name, True
        elif not platform and collection_name.startswith(legacy_prefix):
            yield collection_name, False


def _delete_item_vectors(customer_id: str, type_token: str, item_filter: str) -> dict:
    """Deletes the rows matching `item_filter`, which names one item of the
    type by its key, from every collection that can hold the type on every
    cluster that may hold the customer's vectors (their own and the platform
    cluster they're assigned to), scoped to their rows in shared collections.
    Returns the deleted count per collection."""
    deleted_counts: dict[str, int] = {}
    for client in get_milvus_clients_for_delete(customer_id):
        for collection_name, shared in _tenant_scoped_collections(
            client, customer_id, type_token, f"{customer_id}_{type_token}"
        ):
            scoped = customer_filter(customer_id, item_filter) if shared else item_filter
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
        note_filter = f'note_key == "{_escape_filter_value(req.note_key)}"'
        deleted_counts = _delete_item_vectors(req.customer_id, "notes", note_filter)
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


def _memory_collection_schema(dim: int, description: str):
    """Milvus schema + index for a memory collection.

    MIRRORS encoding_library.processors.memory_processor.MemoryProcessor
    .get_collection_schema — keep the two in sync. (The processor can't be
    imported here: it reaches for the encoding-server's `models.encoding`
    package, which this server doesn't ship.) Field names deliberately match
    NoteProcessor's (note_value/title/client/created_at) so retrieval's fixed
    output_fields list surfaces memory hits; memory_key is the deletion and
    DDB-join handle.
    """
    # Lazy import: pymilvus must not be a price of importing this module.
    from pymilvus import DataType, MilvusClient

    schema = MilvusClient.create_schema(auto_id=False, enable_dynamic_field=True, description=description)
    schema.add_field(field_name="id", datatype=DataType.VARCHAR, max_length=256, is_primary=True)
    schema.add_field(field_name="vector", datatype=DataType.FLOAT_VECTOR, dim=dim)
    schema.add_field(field_name="note_value", datatype=DataType.VARCHAR, max_length=65535)
    schema.add_field(field_name="title", datatype=DataType.VARCHAR, max_length=512)
    schema.add_field(field_name="memory_key", datatype=DataType.VARCHAR, max_length=256)
    schema.add_field(field_name="client", datatype=DataType.VARCHAR, max_length=100)
    schema.add_field(field_name="created_at", datatype=DataType.VARCHAR, max_length=64)
    add_customer_id_field(schema)

    index_params = MilvusClient.prepare_index_params()
    index_params.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")
    return schema, index_params


@router.post("/encode-memory")
def encode_memory(req: EncodeMemoryRequest, request: Request):
    """
    Embed one user memory and upsert it into the shared 'memory_{model}'
    collection (created on first use), stamped with the customer's
    customer_id partition key.

    This is the realtime write path for memory vectors, replacing the
    encoding-server's /encode-memories for memories: that path requires the
    end user's bearer token, which retries from the proxy's extraction
    reconciler don't have — this server already holds the embedding key and
    the Zilliz connection (it embeds recall queries), so the call is
    service-to-service. Memories are single sentences: always exactly one
    chunk, no batch accumulation.

    Idempotent: existing vectors for the memory_key are deleted before the
    insert (Milvus insert does not upsert on duplicate PKs), so re-encodes —
    extraction retries, UPDATE operations — never strand stale rows.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.memory_key or not req.memory_value.strip():
        raise HTTPException(
            status_code=400,
            detail="customer_id, memory_key and memory_value are required",
        )

    # Lazy import: pulls in the embedding stack, which module import (and the
    # route-less unit tests) must not pay for.
    from encoding_library.utils.embedding_utils import EmbeddingKeyMissing, create_embeddings
    from graph.nodes.retrieval import customer_embedding_model

    model_type, model_name = _encode_model(req.customer_id, req.model_type, req.model_name)
    collection_name = shared_collection_name("memory", model_name)
    logger.info(
        "Encoding memory — customer=%s memory_key=%s collection=%s",
        req.customer_id, req.memory_key, collection_name,
    )

    try:
        # The vector DB first: without one the text has nowhere to go, so it
        # is never sent to the embedding provider.
        client = get_milvus_client(req.customer_id)
        encoder = customer_embedding_model(req.customer_id, model_type, model_name)
        embeddings = create_embeddings([req.memory_value], encoder, customer_id=req.customer_id)
        if not embeddings or not embeddings[0].get("vector"):
            count("embedding_failure_total", source="encode_memory", model=model_name)
            raise RuntimeError(f"embedding returned no vector (model {model_type}/{model_name})")
        vector = embeddings[0]["vector"]

        schema, index_params = _memory_collection_schema(
            dim=len(vector),
            description=build_collection_description(model_type, model_name, len(vector)),
        )
        if ensure_collection(client, collection_name, schema, index_params):
            logger.info("Created memory collection '%s' (dim=%d)", collection_name, len(vector))

        client.delete(
            collection_name=collection_name,
            filter=customer_filter(
                req.customer_id, f'memory_key == "{_escape_filter_value(req.memory_key)}"'
            ),
        )
        record = {
            "id": cloud_vectors.row_id(req.customer_id, req.memory_key, 0),
            "customer_id": req.customer_id[:CUSTOMER_ID_MAX_LENGTH],
            "vector": vector,
            "note_value": cloud_vectors.fit(req.memory_value, cloud_vectors.MAX_TEXT_BYTES),
            "title": cloud_vectors.fit(req.title, cloud_vectors.MAX_TITLE_BYTES),
            "memory_key": req.memory_key[:256],
            "client": cloud_vectors.fit(req.client or "memory", cloud_vectors.MAX_CLIENT_BYTES),
            "created_at": req.created_at or datetime.now(timezone.utc).isoformat(),
        }
        # No flush, same as /encode-conversation: the cluster allows ~1 flush
        # per 20s in total and reads see growing segments. A per-memory flush
        # made each call wait out pymilvus's rate-limit retries (~10s average),
        # and an extraction encodes several memories back to back.
        result = client.insert(collection_name=collection_name, data=[record])
        count("vector_store_chunks_total", result.get("insert_count", 1), data_type="MEMORY")
        return {"status": "success", "collection": collection_name}
    except HTTPException:
        raise
    except LimitReached as e:
        # 429 until the reset: the proxy keeps the memory queued and retries it then.
        return refusal_response(e, req.customer_id, "Memory encode")
    except (EmbeddingKeyMissing, VectorDBNotConfigured) as e:
        # Customer state, not an infrastructure failure — 409 so the caller's
        # retry machinery treats it as permanent rather than retrying a 500.
        logger.warning(
            "Cannot encode memory for customer=%s: %s", req.customer_id, e
        )
        raise HTTPException(status_code=409, detail=str(e))
    except Exception as e:
        logger.error(
            "Failed to encode memory for customer=%s memory_key=%s: %s",
            req.customer_id, req.memory_key, e, exc_info=True,
        )
        raise HTTPException(status_code=500, detail="Failed to encode memory")


def _conversation_collection_schema(dim: int, description: str):
    """Milvus schema + index for a conversation collection.

    MIRRORS encoding_library.processors.conversation_processor
    .ConversationProcessor.get_collection_schema — keep the two in sync (same
    import constraint as _memory_collection_schema).
    """
    from pymilvus import DataType, MilvusClient

    schema = MilvusClient.create_schema(auto_id=False, enable_dynamic_field=True, description=description)
    schema.add_field(field_name="id", datatype=DataType.VARCHAR, max_length=256, is_primary=True)
    schema.add_field(field_name="vector", datatype=DataType.FLOAT_VECTOR, dim=dim)
    schema.add_field(field_name="note_value", datatype=DataType.VARCHAR, max_length=65535)
    schema.add_field(field_name="title", datatype=DataType.VARCHAR, max_length=512)
    schema.add_field(field_name="conversation_key", datatype=DataType.VARCHAR, max_length=256)
    schema.add_field(field_name="message_key", datatype=DataType.VARCHAR, max_length=256)
    schema.add_field(field_name="client", datatype=DataType.VARCHAR, max_length=100)
    schema.add_field(field_name="created_at", datatype=DataType.VARCHAR, max_length=64)
    add_customer_id_field(schema)

    index_params = MilvusClient.prepare_index_params()
    index_params.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")
    return schema, index_params


@router.post("/encode-conversation")
def encode_conversation(req: EncodeConversationRequest, request: Request):
    """
    Embed one user/assistant exchange into the shared 'conversation_{model}'
    collection, producing the same rows as the encoding-server pipeline
    (ConversationProcessor): the ids of ports.cloud.vectors.row_id, chunk text
    in note_value.

    The proxy's retry path for exchanges whose pipeline embed never landed:
    the pipeline needs the end user's bearer token, which a later retry
    doesn't have; this call is service-to-service, like /encode-memory.

    Idempotent: the exchange's existing chunks are deleted before the insert,
    so a retry after a pipeline write that did land replaces rather than
    duplicates.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.conversation_key or not req.message_key or not req.text.strip():
        raise HTTPException(
            status_code=400,
            detail="customer_id, conversation_key, message_key and text are required",
        )

    from encoding_library.utils.embedding_utils import EmbeddingKeyMissing, create_chunks, create_embeddings
    from encoding_library.utils.model_registry import get_chunking_params
    from graph.nodes.retrieval import customer_embedding_model

    model_type, model_name = _encode_model(req.customer_id, req.model_type, req.model_name)
    collection_name = shared_collection_name("conversation", model_name)
    logger.info(
        "Encoding conversation exchange — customer=%s message_key=%s collection=%s",
        req.customer_id, req.message_key, collection_name,
    )

    try:
        # The vector DB first: without one the text has nowhere to go, so it
        # is never sent to the embedding provider.
        client = get_milvus_client(req.customer_id)
        chunk_size, chunk_overlap = get_chunking_params(model_type, model_name)
        chunks = create_chunks(req.text, None, chunk_size=chunk_size, chunk_overlap=chunk_overlap)
        encoder = customer_embedding_model(req.customer_id, model_type, model_name)
        embeddings = create_embeddings(chunks, encoder, customer_id=req.customer_id)
        if not embeddings or any(not e.get("vector") for e in embeddings):
            count("embedding_failure_total", source="encode_conversation", model=model_name)
            raise RuntimeError(f"embedding returned no vector (model {model_type}/{model_name})")

        dim = len(embeddings[0]["vector"])
        schema, index_params = _conversation_collection_schema(
            dim=dim,
            description=build_collection_description(model_type, model_name, dim),
        )
        if ensure_collection(client, collection_name, schema, index_params):
            logger.info("Created conversation collection '%s' (dim=%d)", collection_name, dim)

        client.delete(
            collection_name=collection_name,
            filter=customer_filter(
                req.customer_id, f'message_key == "{_escape_filter_value(req.message_key)}"'
            ),
        )
        created_at = req.created_at or datetime.now(timezone.utc).isoformat()
        records = [
            {
                "id": cloud_vectors.row_id(req.customer_id, req.message_key, i),
                "customer_id": req.customer_id[:CUSTOMER_ID_MAX_LENGTH],
                "vector": chunk["vector"],
                "note_value": cloud_vectors.fit(chunk["text"], cloud_vectors.MAX_TEXT_BYTES),
                "title": cloud_vectors.fit(req.title, cloud_vectors.MAX_TITLE_BYTES),
                "conversation_key": req.conversation_key[:256],
                "message_key": req.message_key[:256],
                "client": cloud_vectors.fit(req.client or "web", cloud_vectors.MAX_CLIENT_BYTES),
                "created_at": created_at,
            }
            for i, chunk in enumerate(embeddings)
        ]
        # No flush: the cluster allows ~1 flush per 20s in total and reads see
        # growing segments (see the encoding-server store step).
        result = client.insert(collection_name=collection_name, data=records)
        count("vector_store_chunks_total", result.get("insert_count", len(records)), data_type="CONVERSATION")
        return {"status": "success", "collection": collection_name, "chunks": len(records)}
    except HTTPException:
        raise
    except LimitReached as e:
        # 429 until the reset: the proxy keeps the exchange queued and retries it then.
        return refusal_response(e, req.customer_id, "Conversation encode")
    except (EmbeddingKeyMissing, VectorDBNotConfigured) as e:
        # Customer state — 409 so the proxy's retry treats it as permanent.
        logger.warning("Cannot encode conversation for customer=%s: %s", req.customer_id, e)
        raise HTTPException(status_code=409, detail=str(e))
    except Exception as e:
        logger.error(
            "Failed to encode conversation for customer=%s message_key=%s: %s",
            req.customer_id, req.message_key, e, exc_info=True,
        )
        raise HTTPException(status_code=500, detail="Failed to encode conversation")


@router.post("/delete-memory-vectors")
def delete_memory_vectors(req: DeleteMemoryVectorsRequest, request: Request):
    """
    Hard-delete every vector chunk of a user memory from the vector DB: the
    shared 'memory_{model}' collections (scoped to the customer's rows) plus
    any not-yet-migrated legacy '{customer_id}_memory*' collections, on the
    customer's own cluster and on their platform cluster.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.memory_key:
        raise HTTPException(status_code=400, detail="customer_id and memory_key are required")

    logger.info("Deleting memory vectors — customer=%s memory_key=%s", req.customer_id, req.memory_key)

    try:
        memory_filter = f'memory_key == "{_escape_filter_value(req.memory_key)}"'
        deleted_counts = _delete_item_vectors(req.customer_id, "memory", memory_filter)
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
    shared 'instructions_{model}' collections (scoped to the customer's rows)
    plus any not-yet-migrated legacy '{customer_id}_instructions*' collections,
    on the customer's own cluster and on their platform cluster.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.instruction_key:
        raise HTTPException(status_code=400, detail="customer_id and instruction_key are required")

    logger.info("Deleting instruction vectors — customer=%s instruction_key=%s",
                req.customer_id, req.instruction_key)

    try:
        instruction_filter = f'instruction_key == "{_escape_filter_value(req.instruction_key)}"'
        deleted_counts = _delete_item_vectors(req.customer_id, "instructions", instruction_filter)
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
    earlier 'parts_{model}' ones, scoped to the customer's rows, on the
    customer's own cluster and on their platform cluster.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.part_key:
        raise HTTPException(status_code=400, detail="customer_id and part_key are required")

    logger.info("Deleting part vectors — customer=%s part_key=%s", req.customer_id, req.part_key)

    try:
        part_filter = f'part_key == "{_escape_filter_value(req.part_key)}"'
        deleted_counts = _delete_item_vectors(req.customer_id, "parts", part_filter)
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
    shared 'conversation_{model}' collections (scoped to the customer's rows)
    plus any not-yet-migrated legacy '{customer_id}_conversation*' collections,
    on the customer's own cluster and on their platform cluster. Raises on
    failure so the caller retries.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.conversation_key:
        raise HTTPException(status_code=400, detail="customer_id and conversation_key are required")

    logger.info("Deleting conversation vectors — customer=%s conversation_key=%s", req.customer_id, req.conversation_key)

    try:
        conversation_filter = f'conversation_key == "{_escape_filter_value(req.conversation_key)}"'
        deleted_counts = _delete_item_vectors(req.customer_id, "conversation", conversation_filter)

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
    rows in each shared '{type}_{model}' collection on their own cluster and
    on the platform cluster they're assigned to, and the legacy per-customer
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
            for collection_name in client.list_collections():
                collection_type = collection_data_type(collection_name)
                if collection_type is not None:
                    if req.data_type and req.data_type not in cloud_vectors.data_types_in(collection_type):
                        continue
                    rows = cloud_vectors.rows_of(collection_type, req.data_type) if req.data_type else None
                    result = client.delete(collection_name=collection_name, filter=customer_filter(req.customer_id, rows))
                    count_deleted = result.get("delete_count", 0) if hasattr(result, "get") else 0
                    deleted[collection_name] = deleted.get(collection_name, 0) + count_deleted
                elif not platform and collection_name.startswith(legacy_prefix):
                    client.drop_collection(collection_name=collection_name)
                    dropped.append(collection_name)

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
