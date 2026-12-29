import logging
from typing import Any

from encoding_library.observability import count, track
from encoding_library.utils.embedding_utils import (
    create_embeddings,
    get_embedding_model,
    get_embedding_model_for_customer,
)
from encoding_library.utils.model_registry import parse_collection_description, resolve_model

from graph import off_loop
from graph.visibility import unique_texts, visible_results

logger = logging.getLogger(__name__)


def _vector_db():
    """encoding_library's Zilliz helpers, imported on first use (boto3, pymilvus)."""
    from graph import vector_db_endpoints
    from ports.cloud.lazy import cloud_module

    module = cloud_module("encoding_library.utils.vector_db", "knowledge search")
    vector_db_endpoints.install()
    return module


def get_milvus_client(*args, **kwargs):
    return _vector_db().get_milvus_client(*args, **kwargs)


def collection_data_type(*args, **kwargs):
    return _vector_db().collection_data_type(*args, **kwargs)


def customer_filter(*args, **kwargs):
    return _vector_db().customer_filter(*args, **kwargs)


def escape_filter_value(*args, **kwargs):
    return _vector_db().escape_filter_value(*args, **kwargs)

_embedding_model_cache: dict[tuple[str, str], Any] = {}


def customer_embedding_model(customer_id: str, model_type: str | None, model_name: str | None) -> Any:
    """Embedding encoder for one customer. Local sentence-transformer models
    are heavyweight and keyless, so they stay cached here per model; hosted
    models (voyage/openai) resolve the customer's stored credentials per call
    and are cached inside encoding_library keyed by credential hash — clients
    are reused without ever serving one customer's key to another. Raises
    EmbeddingKeyMissing when the customer has no key for a hosted provider.

    In a search the vendor has the search's whole time and no more
    (off_loop.whole_time): one that never answers gives its thread back."""
    key = resolve_model(model_type, model_name)
    if key[0] == "sentence-transformer":
        if key not in _embedding_model_cache:
            logger.info("Loading embedding model type=%s name=%s (first time)", key[0], key[1])
            _embedding_model_cache[key] = get_embedding_model(*key)
        return _embedding_model_cache[key]
    return get_embedding_model_for_customer(customer_id, *key, timeout_seconds=off_loop.whole_time())


_SEARCH_SECONDS = 20.0

# Extra hits a conversation collection is asked for, at most, to make up for
# the exchanges already in the prompt that are dropped from its hits.
_EXCLUDED_OVERFETCH_CAP = 40


# Shared collections injected into generation context as knowledge.
# conversation is included by product decision (2026-10-20): chat may ground
# answers in the user's past exchanges. The remaining types stay deliberately
# excluded; one that joins needs its check in graph.visibility first:
#  - instructions, parts: back the semantic instruction and part search
#    only — instruction (persona) text and the parts it is made of are not
#    knowledge and must not be injected into context.
#  - memory: has its own consent-gated read paths (the MEMORY node's recall
#    and the search_memories tool), both of which join hits back to DynamoDB —
#    the source of truth. Surfacing raw memory chunks here would bypass
#    consent and resurface deleted memories (stale vectors) as anonymous
#    "knowledge".
#  - notes: no app has them, but vectors made from old ones can still be in
#    a vector DB until they are deleted.
#  - email: no table says which of them the customer still has.
_KNOWLEDGE_TYPES = {"conversation"}


def _discover_collections(
    client, fallback_model: tuple[str | None, str | None]
) -> dict[tuple[str, str], list[str]]:
    """
    Find the shared knowledge collections and group them by embedding model.

    Collections are shared across tenants ('{type}_{model}', customer_id
    partition key) — every search against them must carry a customer_id
    filter. The model is read from the collection-description metadata written
    at creation time (model_registry.build_collection_description); collections
    without metadata fall back to the request-supplied model (or the platform
    default).
    """
    grouped: dict[tuple[str, str], list[str]] = {}
    for name in client.list_collections():
        if collection_data_type(name) not in _KNOWLEDGE_TYPES:
            continue
        model = resolve_model(*fallback_model)
        try:
            meta = parse_collection_description(client.describe_collection(name).get("description"))
            if meta:
                model = resolve_model(meta.get("model_type"), meta.get("model_name"))
        except off_loop.SearchOutOfTime:
            raise
        except Exception as e:
            logger.warning("Could not read metadata for collection '%s': %s", name, e)
        grouped.setdefault(model, []).append(name)
    return grouped


def _asked_of_the_unified_index(top_n: int, threshold: float, threshold_given: bool, exclude_message_ids: set[str],
                                conversation_keys: list[str] | None) -> dict:
    """search_knowledge's question as ports.cloud.rag.search takes it. An exchange's key is its reply's message id."""
    from ports.cloud import rag

    return {"kinds": [rag.CONVERSATION], "top_n": top_n, "parents": conversation_keys,
            "floor": threshold if threshold_given else None, "default_floor": threshold,
            "keep": lambda found: found.key not in exclude_message_ids,
            "spare": min(len(exclude_message_ids), _EXCLUDED_OVERFETCH_CAP)}


async def _from_the_unified_index(customer_id: str, query: str, asked: dict) -> list[dict]:
    """The hits in search_knowledge's shape, best first, each with how it was
    found: `distance` is None for one only its words found."""
    from ports.cloud import rag

    answer = await off_loop.search(customer_id, _SEARCH_SECONDS, rag.search, customer_id, query, use=rag.TOOL, **asked)
    results = unique_texts([{
        "id": found.key, "distance": found.cosine, "match": found.match,
        "entity": {"note_value": found.text, "conversation_key": found.parent, "message_key": found.key},
        "source_collection": found.kind, "conversation_title": found.title,
    } for found in answer.found])
    logger.info("Node retrieval: %d result(s) of the unified index, %s", len(results), answer.mode)
    return results


def _compare_with_the_unified_index(customer_id: str, query: str, results: list[dict], embedded: dict[str, list[float]],
                                    models: dict[str, str], asked: dict) -> None:
    from ports.cloud import rag

    before = {}
    for result in results:
        key = (result.get("entity") or {}).get("message_key")
        if key and collection_data_type(result["source_collection"]) == rag.CONVERSATION:
            before.setdefault(key, rag.Before(rag.CONVERSATION, key, result["distance"], models[result["source_collection"]]))
    rag.compare(customer_id, query, list(before.values()), use=rag.TOOL, embedded=embedded, **asked)


@track("vector_retrieval", source="retrieve")
async def search_knowledge(
    customer_id: str,
    query: str,
    top_n: int,
    similarity_threshold: float,
    search_params: dict,
    model_type: str | None = None,
    model_name: str | None = None,
    exclude_message_ids: set[str] | None = None,
    conversation_keys: list[str] | None = None,
    threshold_given: bool = True,
) -> list[dict]:
    """Semantic search over a customer's knowledge collections.

    The engine behind the search_knowledge_base built-in tool
    (graph.knowledge_tool). Previously also backed the RETRIEVAL graph node;
    that node is gone — knowledge search is model-triggered through the tool.
    Returns result dicts ({id, distance, entity, source_collection}), sorted
    by score, at most top_n. Raises on infrastructure failure, after
    _SEARCH_SECONDS at the latest; callers own their degradation story.

    exclude_message_ids drops the conversation exchanges with those
    message_keys (the turns already in the prompt), fetching that many more
    so the drop doesn't shrink the answer. conversation_keys, when given,
    searches only those conversations' exchanges (scope "this_conversation").
    threshold_given False: similarity_threshold is the caller's default, which
    a deployment's floor for the tools replaces.
    """
    exclude_message_ids = exclude_message_ids or set()
    if conversation_keys is not None and not conversation_keys:
        return []
    import ports

    if (local := ports.installed("search")) is not None:
        return await off_loop.search(customer_id, _SEARCH_SECONDS, local.knowledge, customer_id, query, top_n=top_n,
                                     min_score=similarity_threshold, exclude_message_ids=exclude_message_ids,
                                     conversation_keys=conversation_keys)
    from ports.cloud import rag as unified_index

    asked = _asked_of_the_unified_index(top_n, similarity_threshold, threshold_given, exclude_message_ids, conversation_keys)
    if unified_index.answers(unified_index.TOOL):
        return await _from_the_unified_index(customer_id, query, asked)
    return await off_loop.search(customer_id, _SEARCH_SECONDS, _search_collections, customer_id, query, top_n,
                                 similarity_threshold, search_params, (model_type, model_name), exclude_message_ids,
                                 conversation_keys, asked)


def _search_collections(
    customer_id: str,
    query: str,
    top_n: int,
    similarity_threshold: float,
    search_params: dict,
    fallback_model: tuple[str | None, str | None],
    exclude_message_ids: set[str],
    conversation_keys: list[str] | None,
    asked: dict,
) -> list[dict]:
    """search_knowledge in the customer's own vector DB. `asked`: the question as the unified index takes it."""
    from ports.cloud import rag as unified_index

    conversation_filter = (
        "conversation_key in [" + ", ".join(f'"{escape_filter_value(key)}"' for key in conversation_keys) + "]"
        if conversation_keys else None
    )
    logger.info("Node retrieval: connecting to Zilliz for customer=%s", customer_id)
    # get_milvus_client returns a retry-wrapped client (backoff on every call)
    client = off_loop.limited(get_milvus_client(customer_id))
    logger.info("Node retrieval: connected to Zilliz")

    grouped = _discover_collections(client, fallback_model)
    if not grouped:
        logger.warning("Node retrieval: no knowledge collections exist yet (customer=%s)", customer_id)
        return []

    all_results = []
    embedded: dict[str, list[float]] = {}

    # Embed the query once per distinct model, then search that model's collections.
    # Distances from different models are merged as-is; scores are only strictly
    # comparable within one model, but COSINE keeps them on the same [0,1]-ish scale.
    if conversation_keys:
        # Only the conversation collections hold a conversation's exchanges.
        grouped = {
            model: conversations
            for model, names in grouped.items()
            if (conversations := [name for name in names if collection_data_type(name) == "conversation"])
        }

    for (group_model_type, group_model_name), collection_names in grouped.items():
        logger.info("Node retrieval: embedding query with model_type=%s model_name=%s for %d collection(s)", group_model_type, group_model_name, len(collection_names))
        encoder = customer_embedding_model(customer_id, group_model_type, group_model_name)
        off_loop.check()
        query_embeddings = create_embeddings([query], encoder, customer_id=customer_id)
        if not query_embeddings:
            count("embedding_failure_total", source="retrieve", model=group_model_name)
            logger.error("Node retrieval: embedding creation returned empty result for model %s/%s", group_model_type, group_model_name)
            continue

        query_vector = query_embeddings[0].get("vector")
        embedded[f"{group_model_type}/{group_model_name}"] = query_vector
        logger.info("Node retrieval: query embedded, vector_dim=%d", len(query_vector or []))

        for collection_name in collection_names:
            logger.info("Node retrieval: searching collection '%s' (top_n=%d threshold=%.2f)", collection_name, top_n, similarity_threshold)
            is_conversation = collection_data_type(collection_name) == "conversation"
            search_res = client.search(
                collection_name=collection_name,
                data=[query_vector],
                # Shared collection: the partition-key equality scopes the
                # search to this customer's rows.
                filter=customer_filter(customer_id, conversation_filter if is_conversation else None),
                # An exchange can be chunked, so excluded ones may take more than one slot each.
                limit=top_n + (min(len(exclude_message_ids) * 2, _EXCLUDED_OVERFETCH_CAP) if is_conversation else 0),
                search_params=search_params,
                # The source keys let visible_results check each hit's row
                # and a citation of the hit open it (message_key: the reply).
                output_fields=[
                    "note_value", "title", "subject", "client", "custom_topic", "custom_resolution",
                    "conversation_key", "note_key", "message_key",
                ],
            )

            hits_found = 0
            hits_discarded = 0
            for hits in search_res:
                for hit in hits:
                    distance = hit.get("distance", 0.0)
                    if is_conversation and (hit.get("entity") or {}).get("message_key") in exclude_message_ids:
                        hits_discarded += 1
                        continue
                    if distance >= similarity_threshold:
                        hits_found += 1
                        all_results.append({
                            "id": hit.get("id"),
                            "distance": distance,
                            "entity": hit.get("entity", {}),
                            "source_collection": collection_name,
                        })
                    else:
                        hits_discarded += 1
                        logger.debug("Node retrieval: discarding hit id=%s distance=%.4f < threshold=%.2f", hit.get("id"), distance, similarity_threshold)

            logger.info("Node retrieval: collection '%s' — %d hits kept, %d discarded", collection_name, hits_found, hits_discarded)

    all_results = visible_results(customer_id, all_results)
    all_results.sort(key=lambda x: x["distance"], reverse=True)
    top_results = all_results[:top_n]
    if unified_index.compares(unified_index.TOOL):
        _compare_with_the_unified_index(customer_id, query, top_results, embedded,
                                        {name: model for (_, model), names in grouped.items() for name in names}, asked)
    logger.info("Node retrieval: END — %d total results returned", len(top_results))
    return top_results
