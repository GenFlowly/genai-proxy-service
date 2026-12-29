"""similarity — groups texts that say the same thing, using embeddings.

The Align step of a claim comparison calls it with the claims every vendor
made; a judge model then labels agreement per group. Embeddings make the
grouping consistent where the model alone would be uneven.

Input: `texts`, a list of {id, text} (at most 500). The step sets the
threshold, the cosine similarity at which two texts count as the same (Tools →
Similarity in the editor, default 0.85); the model can't change it. Output:
every text in exactly one cluster; a cluster joins texts linked by a pair at
or above the threshold, and lists those pairs with their scores.

It embeds with the customer's own embedding model and key: the account's one
embedding model (CustomerPreferences.embeddingModel, the model every category
uses; the platform default model when none is chosen yet) on the customer's
stored key for that provider. There is no platform key fallback: without a
key the model reads an error it can work around and the step goes on.

Server-local (not in graph_tools) because it needs encoding_library.
"""
import asyncio
import json
import logging
import os

from graph import off_loop
from graph_tools.base import GraphTool, ToolContext, ToolResult

logger = logging.getLogger(__name__)

MAX_TEXTS = 500
_EMBED_SECONDS = 120.0
DEFAULT_THRESHOLD = 0.85
# Pairs listed in one result, strongest first: a big cluster of 500 near
# duplicates would otherwise list 125k pairs.
_MAX_PAIRS = 300
PREFERENCES_TABLE = os.environ.get("CUSTOMER_PREFERENCES_TABLE", "CustomerPreferences")
# The model a customer embeds with until they choose one (the proxy's
# EmbeddingConstants.MODEL_NAME).
DEFAULT_EMBEDDING_MODEL = "voyage-4-large"
NO_KEY_MESSAGE = (
    "No embedding key on this account, so texts can't be grouped by meaning. "
    "Group them yourself, and say the grouping wasn't checked with embeddings."
)
KEY_REFUSED_MESSAGE = (
    "The embedding provider refused this account's key, so texts can't be grouped by meaning. "
    "Group them yourself, and say the grouping wasn't checked with embeddings."
)


def _key_refused(error: Exception) -> bool:
    text = f"{type(error).__name__} {error}".lower()
    return "authentication" in text or "invalid api key" in text or "api key is invalid" in text or "401" in text


# The order the proxy reads them in (CustomerProfileRepository.chosenEmbeddingModel),
# which is the model the apps show and indexing uses.
_EMBEDDING_MODEL_KEYS = ("embeddingModelConversations", "embeddingModel", "embeddingModelNotes")


def embedding_model_of(customer_id: str) -> tuple[str, str]:
    """(model_type, model_name) the customer embeds with."""
    from graph.credentials import _shared_clients

    ddb, _ = _shared_clients()
    item = ddb.Table(PREFERENCES_TABLE).get_item(
        Key={"customerId": customer_id},
        ProjectionExpression=", ".join(_EMBEDDING_MODEL_KEYS),
    ).get("Item") or {}
    name = next((v.strip() for k in _EMBEDDING_MODEL_KEYS if (v := item.get(k)) and v.strip()), "")
    name = name or DEFAULT_EMBEDDING_MODEL
    return ("openai" if name.startswith("text-embedding") else "voyage"), name


def threshold_of(value) -> float:
    """The step's threshold (cosine similarity, 0 to 1), or the default when it sets none."""
    try:
        threshold = DEFAULT_THRESHOLD if value is None else float(value)
    except (TypeError, ValueError):
        threshold = DEFAULT_THRESHOLD
    return max(0.0, min(threshold, 1.0))


def clusters(ids: list[str], vectors, threshold: float) -> tuple[list[dict], bool]:
    """Every id in exactly one cluster: texts linked by a pair at or above the
    threshold, directly or through others. Returns (clusters, pairs_truncated)."""
    import numpy as np

    matrix = np.asarray(vectors, dtype=float)
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    matrix = matrix / np.where(norms == 0, 1, norms)
    scores = matrix @ matrix.T

    parent = list(range(len(ids)))

    def root(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    first, second = np.where(np.triu(scores >= threshold, k=1))
    pairs = sorted(((float(scores[a, b]), int(a), int(b)) for a, b in zip(first, second)), reverse=True)
    for _, a, b in pairs:
        parent[root(a)] = root(b)

    groups: dict[int, list[int]] = {}
    for i in range(len(ids)):
        groups.setdefault(root(i), []).append(i)
    listed = pairs[:_MAX_PAIRS]
    pairs_of: dict[int, list[dict]] = {}
    for score, a, b in listed:
        pairs_of.setdefault(root(a), []).append({"a": ids[a], "b": ids[b], "score": round(score, 3)})
    out = [{"ids": [ids[i] for i in members], "pairs": pairs_of.get(key, [])}
           for key, members in sorted(groups.items(), key=lambda kv: kv[1][0])]
    return out, len(pairs) > len(listed)


def _embedded(customer_id: str, texts: list[str], model_type: str, model_name: str) -> list[dict]:
    from encoding_library.utils.embedding_utils import create_embeddings
    from graph.nodes.retrieval import customer_embedding_model

    encoder = customer_embedding_model(customer_id, model_type, model_name)
    off_loop.check()
    return create_embeddings(texts, encoder, customer_id)


class SimilarityTool(GraphTool):
    name = "similarity"
    description = (
        "Group texts that say the same thing, by meaning. Give each text an id. "
        "Returns clusters of ids: texts in one cluster are linked by a similarity "
        "at or above the threshold (with the score per pair); a text alike to no "
        "other is a cluster of one. Use it to find which claims agree before you "
        "judge them. At most 500 texts per call."
    )
    parameters = {
        "type": "object",
        "properties": {
            "texts": {
                "type": "array",
                "description": "The texts to group, each with an id you choose.",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "text": {"type": "string"},
                    },
                    "required": ["id", "text"],
                },
            },
        },
        "required": ["texts"],
    }

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        texts = args.get("texts")
        if not isinstance(texts, list) or not texts:
            return ToolResult(content="Error: texts is empty — pass a list of {id, text}.")
        if len(texts) > MAX_TEXTS:
            return ToolResult(content=(
                f"Error: similarity takes at most {MAX_TEXTS} texts per call (got {len(texts)}). "
                "Split them into smaller groups."
            ))
        ids, bodies = [], []
        for i, entry in enumerate(texts):
            if not isinstance(entry, dict) or not str(entry.get("text") or "").strip():
                return ToolResult(content=f"Error: texts[{i}] needs an id and a non-empty text.")
            ids.append(str(entry.get("id") or i + 1))
            bodies.append(str(entry["text"]))
        if len(set(ids)) != len(ids):
            return ToolResult(content="Error: every text needs its own id.")
        threshold = threshold_of(context.runtime.get("similarity_threshold"))

        # Imported here: pulls in the embedding stack, which registry
        # construction must not pay for.
        from encoding_library.utils.embedding_utils import EmbeddingKeyMissing

        try:
            model_type, model_name = await asyncio.to_thread(embedding_model_of, context.customer_id)
            embedded = await off_loop.search(
                context.customer_id, _EMBED_SECONDS, _embedded, context.customer_id, bodies, model_type, model_name)
        except EmbeddingKeyMissing:
            logger.warning("similarity: no embedding key for customer=%s", context.customer_id)
            return ToolResult(content=NO_KEY_MESSAGE)
        except Exception as e:
            if _key_refused(e):
                logger.warning("similarity: embedding key refused for customer=%s — %s", context.customer_id, e)
                return ToolResult(content=KEY_REFUSED_MESSAGE)
            logger.error("similarity: FAILED — %s", e, exc_info=True)
            return ToolResult(content=(
                "Grouping by meaning failed this time (the embedding provider returned an error). "
                "Group the texts yourself."
            ))

        grouped, truncated = clusters(ids, [row["vector"] for row in embedded], threshold)
        logger.info("similarity: customer=%s texts=%d clusters=%d threshold=%.2f model=%s",
                    context.customer_id, len(ids), len(grouped), threshold, model_name)
        result = {"threshold": threshold, "model": model_name, "clusters": grouped}
        if truncated:
            result["note"] = f"Only the {_MAX_PAIRS} strongest pairs are listed."
        return ToolResult(content=json.dumps(result, ensure_ascii=False), details={"model": model_name})
