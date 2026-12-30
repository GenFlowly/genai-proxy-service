import logging
from typing import Any

from encoding_library.observability import track
from encoding_library.utils.embedding_utils import get_embedding_model, get_embedding_model_for_customer
from encoding_library.utils.model_registry import resolve_model

import ports
from graph import off_loop
from graph.visibility import unique_texts

logger = logging.getLogger(__name__)


_embedding_model_cache: dict[tuple[str, str], Any] = {}


def customer_embedding_model(customer_id: str, model_type: str | None, model_name: str | None) -> Any:
    """Embedding encoder for one customer. Local sentence-transformer models
    are heavyweight and keyless, so they stay cached here per model; hosted
    models (voyage/openai) resolve the customer's stored credentials per call
    and are cached inside encoding_library keyed by credential hash — clients
    are reused without ever serving one customer's key to another. Raises
    EmbeddingKeyMissing when the customer has no key for a hosted provider.

    In a search the vendor has the time the search has left
    (create_embeddings): one that never answers gives its thread back."""
    key = resolve_model(model_type, model_name)
    if key[0] == "sentence-transformer":
        if key not in _embedding_model_cache:
            logger.info("Loading embedding model type=%s name=%s (first time)", key[0], key[1])
            _embedding_model_cache[key] = get_embedding_model(*key)
        return _embedding_model_cache[key]
    return get_embedding_model_for_customer(customer_id, *key)


_SEARCH_SECONDS = 20.0

# Extra hits asked for, at most, to make up for the exchanges already in the
# prompt that are dropped.
_EXCLUDED_OVERFETCH_CAP = 40


# Only past exchanges ground an answer. Instructions and parts are not
# knowledge, and memories have read paths of their own, which ask for consent
# (graph.nodes.memory, graph.memory_tool).
async def _from_the_unified_index(customer_id: str, query: str, top_n: int, threshold: float, threshold_given: bool,
                                  exclude_message_ids: set[str], conversation_keys: list[str] | None) -> list[dict]:
    """The hits in search_knowledge's shape, best first, each with how it was
    found: `distance` is None for one only its words found. An exchange's key
    is its reply's message id."""
    from ports.cloud import rag

    answer = await off_loop.search(
        customer_id, _SEARCH_SECONDS, rag.search, customer_id, query, use=rag.TOOL, kinds=[rag.CONVERSATION], top_n=top_n,
        parents=conversation_keys, floor=threshold if threshold_given else None, default_floor=threshold,
        keep=lambda found: found.key not in exclude_message_ids, spare=min(len(exclude_message_ids), _EXCLUDED_OVERFETCH_CAP))
    results = unique_texts([{
        "id": found.key, "distance": found.cosine, "match": found.match,
        "entity": {"note_value": found.text, "conversation_key": found.parent, "message_key": found.key},
        "source_collection": found.kind, "conversation_title": found.title,
    } for found in answer.found])
    logger.info("Node retrieval: %d result(s) of the unified index, %s", len(results), answer.mode)
    return results


@track("vector_retrieval", source="retrieve")
async def search_knowledge(
    customer_id: str,
    query: str,
    top_n: int,
    similarity_threshold: float,
    exclude_message_ids: set[str] | None = None,
    conversation_keys: list[str] | None = None,
    threshold_given: bool = True,
) -> list[dict]:
    """What the search_knowledge_base built-in tool (graph.knowledge_tool) finds
    in the customer's past exchanges: result dicts ({id, distance, entity,
    source_collection}), best first, at most top_n. Raises when the search
    fails, after _SEARCH_SECONDS at the latest; callers own their degradation story.

    exclude_message_ids drops the exchanges with those message ids (the turns
    already in the prompt), fetching that many more so the drop doesn't shrink
    the answer. conversation_keys, when given,
    searches only those conversations' exchanges (scope "this_conversation").
    threshold_given False: similarity_threshold is the caller's default, which
    a deployment's floor for the tools replaces.
    """
    exclude_message_ids = exclude_message_ids or set()
    if conversation_keys is not None and not conversation_keys:
        return []
    if (local := ports.installed("search")) is not None:
        return await off_loop.search(customer_id, _SEARCH_SECONDS, local.knowledge, customer_id, query, top_n=top_n,
                                     min_score=similarity_threshold, exclude_message_ids=exclude_message_ids,
                                     conversation_keys=conversation_keys)
    return await _from_the_unified_index(customer_id, query, top_n, similarity_threshold, threshold_given, exclude_message_ids,
                                         conversation_keys)
