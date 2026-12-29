"""search_knowledge_base: semantic search over the customer's knowledge base.

Backend-executed tool bound to the response generator: the model decides
WHETHER to search (it skips chitchat turns a pipeline would retrieve for),
writes its own query, and iterates — it can refine the query after reading the
first results, which a feed-forward RETRIEVAL node structurally cannot do.
Same retriever core as the RETRIEVAL node (graph.nodes.retrieval
.search_knowledge), so relevance improvements land on both paths.

Lives in graph/ rather than graph_tools/tools/ deliberately: it reaches into
the server's retrieval stack (pymilvus, encoding_library), and graph_tools is
kept extractable (stdlib + httpx only). It is registered as a built-in by
graph.tools_runtime, but EXPLICIT-ONLY: a TOOL_EXECUTOR node must name it in
its config's "tools" list — the all-built-ins enablement default excludes it,
so adding this tool can never make an existing pipeline graph retrieve twice.

No credential_ref: the vector store is reached by customer_id through the same
server-held connection the RETRIEVAL node uses, not a caller credential.
"""
import asyncio
import logging

from content_logging import redact
from graph_tools.base import GraphTool, Source, ToolContext, ToolResult

logger = logging.getLogger(__name__)

_DEFAULT_TOP_K = 5
_TOP_K_CAP = 20
# Matches the request-schema default the RETRIEVAL node runs with, so the tool
# is no noisier than the pipeline unless the model explicitly loosens it.
_DEFAULT_MIN_SCORE = 0.6
# Same Milvus search params the request schema defaults to (models.py).
_DEFAULT_SEARCH_PARAMS = {"metric_type": "COSINE", "params": {"nprobe": 10}}


# A hit's data type (its shared collection's first name token) -> the ref type
# the apps open it by, and how the model is told what it is reading.
_REF_TYPES = {"notes": "note", "conversation": "conversation"}
_KIND_LABELS = {"notes": "Note", "conversation": "Past conversation"}


def _ref(data_type: str, result: dict) -> dict | None:
    """Where the apps open a hit: the note, or the conversation at the reply the
    chunk came from. None when the hit lacks its key."""
    entity = result.get("entity") or {}
    ref_type = _REF_TYPES.get(data_type)
    if ref_type == "note":
        key = entity.get("note_key")
    elif ref_type == "conversation":
        key = entity.get("conversation_key")
    else:
        return None
    if not key:
        return None
    ref = {"type": ref_type, "key": key}
    if ref_type == "conversation" and entity.get("message_key"):
        ref["messageId"] = entity["message_key"]
    return ref


def _source(result: dict) -> Source:
    """One hit as a citable source, titled by the note's or the
    conversation's title. The model reads what kind of item it is and its
    similarity score (to judge relevance itself instead of trusting a cutoff)
    above the chunk; neither is stored."""
    entity = result.get("entity") or {}
    data_type = str(result.get("source_collection") or "").split("_", 1)[0]
    title = entity.get("title") or result.get("conversation_title") or ""
    similarity = result.get("distance", 0.0)
    how = "matches the words" if similarity is None else f"similarity {similarity:.2f}"
    head = f"{_KIND_LABELS.get(data_type, 'Document')} · {how}"
    body = (entity.get("note_value") or "").strip()
    return Source(
        title=title.strip(),
        url="",
        content=f"{head}\n{body}" if body else head,
        origin="knowledge",
        ref=_ref(data_type, result),
    )


class SearchKnowledgeBaseTool(GraphTool):
    name = "search_knowledge_base"
    credential_ref = None
    description = (
        "Search this customer's private knowledge base (their stored "
        "documents, records, and past conversation history) for information "
        "relevant to the user's question. Call this whenever the answer may "
        "depend on the customer's own data rather than general knowledge, "
        "including things they told you in earlier conversations. Write a focused, "
        "keyword-style query. You may call it several times with different "
        "queries to cover multi-part questions, or refine the query after "
        "reading the first results. If nothing comes back, retry once with "
        "broader phrasing or a lower min_score before concluding the "
        "knowledge base does not cover the topic."
    )
    parameters = {
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": (
                    "The search query — specific and keyword-focused, e.g. "
                    "'refund policy digital purchases' rather than a full sentence."
                ),
            },
            "top_k": {
                "type": "integer",
                "description": (
                    f"How many results to return (default {_DEFAULT_TOP_K}, "
                    f"max {_TOP_K_CAP}). Raise it for broad or multi-part questions."
                ),
            },
            "min_score": {
                "type": "number",
                "description": (
                    "Minimum similarity score in [0, 1] (default "
                    f"{_DEFAULT_MIN_SCORE}). Lower it (e.g. 0.4) to cast a wider "
                    "net when a first search returns nothing."
                ),
            },
            "scope": {
                "type": "string",
                "enum": ["all", "this_conversation"],
                "description": (
                    "'all' (default) searches everything; 'this_conversation' "
                    "searches only the earlier exchanges of this conversation, "
                    "e.g. details the conversation snapshot summarized away."
                ),
            },
        },
        "required": ["query"],
    }

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        query = (args.get("query") or "").strip()
        if not query:
            return ToolResult(content="Error: query is empty — pass a search query.")

        try:
            top_k = int(args.get("top_k") or _DEFAULT_TOP_K)
        except (TypeError, ValueError):
            top_k = _DEFAULT_TOP_K
        top_k = max(1, min(top_k, _TOP_K_CAP))
        min_score_given = True
        try:
            min_score = float(args.get("min_score"))
        except (TypeError, ValueError):
            min_score, min_score_given = _DEFAULT_MIN_SCORE, False
        min_score = max(0.0, min(min_score, 1.0))

        logger.info(
            "search_knowledge_base: customer=%s top_k=%d min_score=%.2f query='%s'",
            context.customer_id, top_k, min_score, redact(query, 100),
        )
        # Imported here, not at module top: pulls in pymilvus + the embedding
        # stack, which registry construction (and the graph_tools-only unit
        # tests) must not pay for.
        import ports
        from encoding_library.utils.embedding_utils import EmbeddingKeyMissing

        if ports.installed("search") is not None:
            class VectorDBNotConfigured(Exception):  # noqa: N801  (the host's own index needs none)
                pass
        else:
            from ports.cloud.lazy import cloud_module

            VectorDBNotConfigured = cloud_module("encoding_library.utils.vector_db",  # noqa: N806
                                                 "knowledge search").VectorDBNotConfigured
        from graph.nodes.retrieval import search_knowledge

        # The exchanges already in the prompt (and the ones they were forked
        # from) never come back as hits; the ones a snapshot folded do.
        window = context.runtime.get("context_window") or {}
        this_conversation = args.get("scope") == "this_conversation"
        if this_conversation and not window.get("conversation_id"):
            return ToolResult(content=(
                "This conversation has no earlier exchanges to search. Answer from the "
                "conversation, or search with scope 'all'."
            ))
        try:
            conversation_keys = None
            if this_conversation:
                from graph.visibility import conversation_lineage

                conversation_keys = await asyncio.to_thread(
                    conversation_lineage, context.customer_id, window["conversation_id"])
            results = await search_knowledge(
                customer_id=context.customer_id,
                query=query,
                top_n=top_k,
                similarity_threshold=min_score,
                search_params=_DEFAULT_SEARCH_PARAMS,
                exclude_message_ids=set(window.get("exclude_message_ids") or []),
                conversation_keys=conversation_keys,
                threshold_given=min_score_given,
            )
        except EmbeddingKeyMissing:
            # Chat stays ungrounded rather than failing the turn: no stored
            # embedding key means the knowledge base simply can't be searched.
            logger.warning(
                "search_knowledge_base: no embedding key for customer=%s", context.customer_id
            )
            return ToolResult(
                content=(
                    "Knowledge base search is unavailable (no embedding provider key "
                    "configured). Answer from the conversation alone and tell the user "
                    "their knowledge base won't be searched until they add an "
                    "embedding API key in settings."
                )
            )
        except VectorDBNotConfigured as e:
            # Same degrade path: no stored vector DB means nothing to search.
            logger.warning(
                "search_knowledge_base: no vector DB configured for customer=%s", context.customer_id
            )
            if getattr(e, "code", None) == "NO_PLATFORM_KEY":
                # A PAYGO customer no platform cluster serves right now:
                # nothing for them to connect, so don't send them to settings.
                return ToolResult(
                    content=(
                        "Knowledge base search is unavailable right now. Answer from the "
                        "conversation alone and tell the user their knowledge base couldn't "
                        "be searched this time."
                    )
                )
            return ToolResult(
                content=(
                    "Knowledge base search is unavailable (no vector database "
                    "configured). Answer from the conversation alone and tell the user "
                    "their knowledge base won't be searched until one is connected."
                )
            )
        except Exception as e:
            # Degrade to a message the model can act on — an exception here
            # would become "Error executing ..." anyway, but this phrasing
            # tells the model what to do next.
            logger.error("search_knowledge_base: FAILED — %s", e, exc_info=True)
            return ToolResult(
                content=(
                    f"Knowledge base search failed for '{query}'. Try again, or "
                    "answer from the conversation alone and tell the user you "
                    "could not check their knowledge base."
                )
            )

        if not results:
            return ToolResult(
                content=(
                    f"No knowledge base results for '{query}' at min_score "
                    f">= {min_score:.2f}. Try different or broader keywords, or "
                    "lower min_score; if nothing turns up, the knowledge base "
                    "likely does not cover this topic."
                )
            )
        # A hybrid answer is in the order of both lists, not of the similarity alone.
        order = "best match" if any("match" in r for r in results) else "highest similarity"
        # The host numbers these with the turn's other sources and renders
        # them, so the answer cites a note the way it cites a web page.
        return ToolResult(
            content=(
                f"Knowledge base results for '{query}' ({len(results)} match(es), "
                f"{order} first). Use them where they are relevant; if "
                "they do not cover the question, you may search again with "
                "different keywords."
            ),
            sources=[_source(r) for r in results],
        )
