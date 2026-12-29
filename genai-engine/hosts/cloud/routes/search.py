import logging
import traceback

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from content_logging import describe_error, redact, without_error_texts
from encoding_library.observability import count, track
from encoding_library.utils.embedding_utils import EmbeddingKeyMissing, create_embeddings
from encoding_library.utils.model_registry import parse_collection_description, resolve_model
from encoding_library.utils.paygo import PaygoRefusal
from encoding_library.utils.vector_db import (
    TenantIsolationError,
    VectorDBNotConfigured,
    collection_data_type,
    customer_filter,
    escape_filter_value,
    get_milvus_client,
)
from graph import messages, off_loop
from graph.fusion import fuse_items, like_filter, query_words
from graph.nodes.retrieval import customer_embedding_model
from ports.cloud import rag as unified_index
from ports.cloud import vectors as cloud_vectors
import service_auth
from routes import unified_search
from routes.paygo_refusals import refusal_response

logger = logging.getLogger(__name__)

router = APIRouter()

# pymilvus prints a failed request with its whole filter, which here holds the words of a search. The error
# it raises comes to the caller all the same. A filter, for pymilvus sets its loggers' levels when it is
# imported, which can be later than this.
logging.getLogger("pymilvus.decorators").addFilter(lambda record: record.levelno < logging.ERROR)
# The client this route is given logs each attempt that failed, with that error.
logging.getLogger("encoding_library.utils.retry").addFilter(without_error_texts)

# Chunk-level fan-out per collection; several chunks usually collapse into one
# source item, so this is deliberately larger than the result limit.
_CHUNK_SEARCH_LIMIT = 50

# The proxy waits longer, so it is told of a search out of time.
_SEARCH_SECONDS = 20.0

# Collections are shared across tenants, named '{type}_{model_name}' with a
# customer_id partition key (encoding_library.utils.vector_db); the first
# name segment is the data type, but for an instructions collection, which
# holds parts too (ports.cloud.vectors). Per-type grouping key: chunk hits sharing
# this entity field collapse into one result. Types absent from this map
# (including future ones) group by the row id — one result per vector —
# which is always safe; add an entry here when a new chunked type ships.
_GROUP_FIELD_BY_TYPE = {
    "conversation": "conversation_key",
    "memory": "memory_key",
    "instructions": "instruction_key",
    "parts": "part_key",
}

# No app has notes or emails, but vectors made from old ones can still be in a
# vector DB until they are deleted: their collections are never searched.
_NOT_SEARCHED = {"notes", "email"}

# Requested across all collections; schemas have enable_dynamic_field=True so
# fields a given schema lacks are tolerated (same convention as the RAG
# retrieval node's fixed output_fields list).
_OUTPUT_FIELDS = [
    "note_value", "title", "subject", "client", "created_at", "date",
    "conversation_key", "message_key", "memory_key",
    "instruction_key", "part_key", "version", "category",
]


class SearchRequest(BaseModel):
    customer_id: str
    query: str
    top_n: int = 10
    # Data types to search (e.g. ["conversation", "memory"]); None = everything
    types: list[str] | None = None
    similarity_threshold: float = 0.0
    # Per-type allow-list of group-key values, e.g.
    # {"instructions": ["INS-1", "INS-2"], "parts": ["PRT-1"]}. A listed type
    # is matched by group key INSTEAD of by the caller's customer_id — the
    # caller owns access control there, and the rows may live under other
    # customers' partitions (shared items are indexed once, under their
    # creator). An empty list means the caller can access nothing of that
    # type. Unlisted types keep the customer_id scope.
    allowed_keys: dict[str, list[str]] | None = None
    # The same keys by the customer who holds each item, e.g.
    # {"instructions": {"CU1": ["INS-1"], "CU2": ["INS-2"]}}: the unified index
    # keeps an item in its holder's partition. A proxy that does not send it
    # yet is answered from the collections.
    allowed_from: dict[str, dict[str, list[str]]] | None = None


def _row_filter(req: SearchRequest, collection_type: str, data_type: str, also: str = "") -> str | None:
    """
    Milvus filter for one data type's rows in one collection: the caller's own
    partition by default; types listed in allowed_keys are matched by group
    key instead (losing partition pruning — the allow-list IS the access
    control). `also` is a further condition. None means nothing can match —
    skip the collection. Types without a group field can't be key-filtered, so
    an allow-list on them skips too rather than silently widening to customer
    scope. An empty key is no item's: as an instruction_key it would match
    every customer's parts.
    """
    allowed = (req.allowed_keys or {}).get(data_type)
    if allowed is None:
        # One group behind the customer's term, the only shape a platform cluster's tenant guard accepts.
        conditions = [c for c in (cloud_vectors.rows_of(collection_type, data_type), also) if c]
        return customer_filter(req.customer_id, " and ".join(conditions))
    group_field = _GROUP_FIELD_BY_TYPE.get(data_type)
    keys = [key for key in allowed if key]
    if not group_field or not keys:
        return None
    quoted = ", ".join(f'"{escape_filter_value(key)}"' for key in keys)
    keyed = f"{group_field} in [{quoted}]"
    return f"{keyed} and ({also})" if also else keyed


def _is_text(value: str) -> bool:
    """Whether the value can be sent anywhere: JSON can hold half of a surrogate pair, UTF-8 can't."""
    try:
        value.encode()
    except UnicodeEncodeError:
        return False
    return True


def _snippet(entity: dict) -> str:
    return entity.get("note_value") or entity.get("subject") or ""


def _title(entity: dict) -> str:
    return entity.get("title") or entity.get("subject") or ""


def _not_configured_detail(e: Exception) -> dict:
    # error_type tells the caller which setting is missing, so the app can
    # point the user at it.
    error_type = (
        "embedding_key_missing" if isinstance(e, EmbeddingKeyMissing) else "vector_db_not_configured"
    )
    code = "SEARCH_EMBEDDING_KEY_MISSING" if isinstance(e, EmbeddingKeyMissing) else "SEARCH_VECTOR_DB_NOT_CONFIGURED"
    detail = messages.safe_detail(e, code)
    return {"error_type": error_type, "message": detail["error"], **detail}


def _item_of(data_type: str, collection_name: str, hit_id, entity: dict, score: float) -> dict | None:
    group_field = _GROUP_FIELD_BY_TYPE.get(data_type)
    group_value = (entity.get(group_field) if group_field else None) or hit_id
    if not group_value:
        return None
    return {
        "type": data_type,
        "key": str(group_value),
        "score": score,
        "snippet": _snippet(entity),
        "title": _title(entity),
        "created_at": entity.get("created_at") or entity.get("date") or "",
        "client": entity.get("client", ""),
        "matched_chunks": 1,
        "source_collection": collection_name,
    }


def _group(by_item: dict, item: dict) -> None:
    """One entry per (type, key): the best chunk's fields, every chunk counted."""
    key = (item["type"], item["key"])
    existing = by_item.get(key)
    if existing is None:
        by_item[key] = item
        return
    existing["matched_chunks"] += 1
    if item["score"] > existing["score"]:
        existing.update(score=item["score"], snippet=item["snippet"], title=item["title"], created_at=item["created_at"])


def _keyword_hits(client, req: SearchRequest, collection_name: str, collection_type: str, data_type: str,
                  words: list[str], by_item: dict) -> bool:
    """The chunks holding every query word, through Milvus's `like` over the
    chunk text (the same chunks the vectors are over): the keyword leg. A
    platform cluster refuses a filter that isn't the customer's own
    (allow-listed instructions and parts), which leaves that type to vectors;
    a refusal of the customer's own scope fails the search. False when the
    vector DB did not answer, which is never the same as no hit."""
    if not words:
        return True
    try:
        rows = client.query(
            collection_name=collection_name,
            filter=_row_filter(req, collection_type, data_type, like_filter("note_value", words)),
            output_fields=_OUTPUT_FIELDS,
            limit=_CHUNK_SEARCH_LIMIT,
        )
    except TenantIsolationError:
        if data_type not in (req.allowed_keys or {}):
            raise
        return True
    except off_loop.SearchOutOfTime:
        raise
    except Exception as e:
        # Its text can quote the filter, and that the words of the search.
        count("keyword_search_failure_total", source="search")
        logger.error("Keyword search over '%s' failed: %s", collection_name, describe_error(e))
        return False
    for row in rows:
        if cloud_vectors.row_data_type(collection_type, row) != data_type:
            continue
        item = _item_of(data_type, collection_name, row.get("id"), row, 0.0)
        if item is not None:
            _group(by_item, item)
    return True


def _found(req: SearchRequest, wanted_types: set[str] | None) -> dict:
    """The answer to `req` from the customer's collections."""
    client = off_loop.limited(get_milvus_client(req.customer_id))

    # Group the shared collections by embedding model (from the
    # collection-description metadata) so the query is embedded once per
    # distinct model — same convention as the RAG retrieval node.
    grouped: dict[tuple[str, str], list[tuple[str, str, str]]] = {}
    for name in client.list_collections():
        collection_type = collection_data_type(name)
        if collection_type is None or collection_type in _NOT_SEARCHED:
            continue
        data_types = [t for t in cloud_vectors.data_types_in(collection_type)
                      if (wanted_types is None or t in wanted_types)
                      and _row_filter(req, collection_type, t) is not None]
        if not data_types:
            continue
        model = resolve_model(None, None)
        try:
            meta = parse_collection_description(client.describe_collection(name).get("description"))
            if meta:
                model = resolve_model(meta.get("model_type"), meta.get("model_name"))
        except off_loop.SearchOutOfTime:
            raise
        except Exception as e:
            logger.warning("Could not read metadata for collection '%s': %s", name, describe_error(e))
        grouped.setdefault(model, []).extend((name, collection_type, t) for t in data_types)

    if not grouped:
        logger.info("No matching collections for customer %s", req.customer_id)
        return {"results": [], "part_failed": False}

    # Best chunk hit per (type, group key) across all collections, one map per leg
    by_vector: dict[tuple[str, str], dict] = {}
    by_keyword: dict[tuple[str, str], dict] = {}
    words = query_words(req.query)
    keyless = False
    failed = False
    embedded: dict[str, list[float]] = {}
    for (model_type, model_name), collections in grouped.items():
        for collection_name, collection_type, data_type in collections:
            if not _keyword_hits(client, req, collection_name, collection_type, data_type, words, by_keyword):
                failed = True
        try:
            encoder = customer_embedding_model(req.customer_id, model_type, model_name)
            off_loop.check()
            query_embeddings = create_embeddings([req.query], encoder, customer_id=req.customer_id)
        except EmbeddingKeyMissing as e:
            if isinstance(e, PaygoRefusal):
                raise
            # No key for this model's vendor: this leg answers by words alone.
            keyless = True
            continue
        if not query_embeddings:
            count("embedding_failure_total", source="search", model=model_name)
            logger.error("Query embedding failed for model %s/%s", model_type, model_name)
            failed = True
            continue
        query_vector = query_embeddings[0].get("vector")
        embedded[f"{model_type}/{model_name}"] = query_vector

        for collection_name, collection_type, data_type in collections:
            try:
                search_res = client.search(
                    collection_name=collection_name,
                    data=[query_vector],
                    # Customer partition by default; allow-listed types match
                    # by group key across partitions (see _row_filter).
                    filter=_row_filter(req, collection_type, data_type),
                    limit=_CHUNK_SEARCH_LIMIT,
                    output_fields=_OUTPUT_FIELDS,
                )
            except TenantIsolationError:
                # Library 0.1.53's guard takes no list of parts on an instructions collection. Any
                # other refusal is a fault, never an empty answer.
                if (collection_type, data_type) == (cloud_vectors.INSTRUCTIONS, cloud_vectors.PARTS) and req.allowed_keys \
                        and data_type in req.allowed_keys:
                    continue
                raise
            except off_loop.SearchOutOfTime:
                raise
            except Exception as e:
                count("vector_search_failure_total", source="search")
                logger.error("Vector search over '%s' failed: %s", collection_name, describe_error(e))
                failed = True
                continue
            for hits in search_res:
                for hit in hits:
                    distance = hit.get("distance", 0.0)
                    if distance < req.similarity_threshold:
                        continue
                    entity = hit.get("entity", {})
                    if cloud_vectors.row_data_type(collection_type, entity) != data_type:
                        continue
                    item = _item_of(data_type, collection_name, hit.get("id"), entity, distance)
                    if item is not None:
                        _group(by_vector, item)

    vector_items = sorted(by_vector.values(), key=lambda r: r["score"], reverse=True)
    keyword_items = sorted(by_keyword.values(), key=lambda r: r["created_at"], reverse=True)
    results = fuse_items(vector_items, keyword_items, key=lambda r: (r["type"], r["key"]), top_n=req.top_n)
    if failed and not results:
        raise RuntimeError("one leg failed and the other found nothing")
    for result in results:
        if result["match"] == "keyword":
            result["score"] = None
    logger.info(
        "Unified search — %d vector and %d keyword item(s), returning %d%s",
        len(by_vector), len(by_keyword), len(results), " (no embedding key: by words)" if keyless else "",
    )
    unified_search.compare(req, results, embedded, {name: model_name for (_, model_name), collections in grouped.items()
                                                    for name, _, _ in collections})
    return {"results": results, "part_failed": failed}


@router.post("/search")
@track("vector_retrieval", source="search")
async def search(req: SearchRequest, request: Request):
    """
    Hybrid search over a customer's vector collections — conversations,
    memories, emails and any future data type, never notes (I-9 rule 31). Two legs
    over the same chunks: the nearest by vector, and those holding every query
    word (Milvus `like` over the chunk text), fused by reciprocal rank; an item
    found both ways answers once, with its vector score and `match: semantic`,
    a keyword-only one with `match: keyword` and no score. Chunk hits are
    grouped per source item (conversation, memory, ...); each item returns once
    with its best-matching snippet. Without an embedding key the vector leg is
    skipped and the answer is keyword-only over whatever chunks the account's
    vector DB holds (a web-only account without a key holds none). A leg that
    failed leaves the answer to the other and is told as `part_failed`: a caller
    that shows none of the results must not call that no match. When the other
    found nothing either, the search fails. Callers own
    enrichment and visibility filtering (archived conversations, forgotten
    memories) — the index knows only chunk text and keys. A search out of time
    is a 504, never an empty answer.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.query.strip():
        raise HTTPException(status_code=400, detail="customer_id and query are required")
    if not all(map(_is_text, (req.query, *(key for keys in (req.allowed_keys or {}).values() for key in keys)))):
        raise HTTPException(status_code=400, detail="query and allowed_keys have to be valid Unicode")

    if unified_index.answers(unified_index.SEARCH) and (asked := unified_search.asked_of(req)) is not None:
        return await unified_search.answer(req, asked, _SEARCH_SECONDS)

    wanted_types = {t.strip().lower() for t in req.types} if req.types else None
    logger.info(
        "Unified search — customer=%s types=%s allowed_keys=%s query='%s'",
        req.customer_id,
        sorted(wanted_types) if wanted_types else "all",
        {t: len(keys) for t, keys in req.allowed_keys.items()} if req.allowed_keys else None,
        redact(req.query, 100),
    )

    try:
        return await off_loop.search(req.customer_id, _SEARCH_SECONDS, _found, req, wanted_types)
    except PaygoRefusal as e:
        # A PAYGO FREE customer at a cap (429) or no platform key (503): coded
        # as the proxy codes them, so it relays them to the app as they are.
        return refusal_response(e, req.customer_id, "Search")
    except (VectorDBNotConfigured, EmbeddingKeyMissing) as e:
        # Customer state, not an infrastructure failure: no vector DB
        # configured, or no embedding key. 409 so the caller can tell the
        # user why instead of showing mysteriously empty results.
        logger.warning("Unified search unavailable for customer=%s: %s", req.customer_id, e)
        raise HTTPException(status_code=409, detail=_not_configured_detail(e))
    except off_loop.SearchOutOfTime:
        logger.warning("Unified search out of time for customer=%s", req.customer_id)
        raise HTTPException(status_code=504, detail="Search timed out")
    except Exception as e:
        logger.error("Unified search failed for customer=%s: %s\n%s", req.customer_id, describe_error(e),
                     "".join(traceback.format_tb(e.__traceback__)).rstrip())
        raise HTTPException(status_code=500, detail="Search failed")
