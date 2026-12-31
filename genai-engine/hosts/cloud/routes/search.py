"""POST /search from the unified index (ports.cloud.rag)."""
import logging
from typing import Any, Mapping

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

import service_auth
from content_logging import redact
from encoding_library.observability import count, track
from graph import off_loop
from ports.cloud import rag

logger = logging.getLogger(__name__)

router = APIRouter()

# The proxy waits longer, so it is told of a search out of time.
_SEARCH_SECONDS = 20.0

# The request's data types and the index's kinds.
KINDS = {"conversation": rag.CONVERSATION, "memory": rag.MEMORY, "instructions": rag.INSTRUCTION, "parts": rag.PART}
_TYPES = {kind: data_type for data_type, kind in KINDS.items()}
_WHOLE_CHUNK = frozenset({rag.INSTRUCTION, rag.PART})


class SearchRequest(BaseModel):
    customer_id: str
    query: str
    top_n: int = 10
    # Data types to search (e.g. ["conversation", "memory"]); None = everything
    types: list[str] | None = None
    # The exact items the customer may see of these types, by the customer who
    # holds each: {"instructions": {"CU1": ["INS-1"], "CU2": ["INS-2"]}}. The
    # caller owns access control there. An empty map means they can see nothing
    # of that type. Types that are not listed are searched among the customer's own.
    allowed_from: dict[str, dict[str, list[str]]] | None = None


def _refused(message: str) -> HTTPException:
    return HTTPException(status_code=400, detail={"code": "INVALID_BODY", "message": message})


def _is_text(value: str) -> bool:
    """Whether the value can be sent anywhere: JSON can hold half of a surrogate pair, UTF-8 can't."""
    try:
        value.encode()
    except UnicodeEncodeError:
        return False
    return True


def _asked_of(req: SearchRequest) -> dict[str, Any]:
    """What the request asks of the index, as ports.cloud.rag.search takes it."""
    types = list(dict.fromkeys(t.strip().lower() for t in req.types)) if req.types else list(KINDS)
    if any(t not in KINDS for t in types):
        raise _refused("types names an unknown type")
    asked: dict[str, Any] = {"kinds": [KINDS[t] for t in types], "top_n": max(1, req.top_n), "per_conversation": True}
    listed = [t for t in types if t in (req.allowed_from or {})]
    if not listed:
        return asked
    if len(listed) < len(types):
        # One search reads either the customer's own items or the named ones: the rest would be dropped unsaid.
        raise _refused("allowed_from names some of the types only")
    only: dict[str, set[tuple[str, str]]] = {}
    for data_type in listed:
        for holder, keys in req.allowed_from[data_type].items():
            if holder and (named := {(KINDS[data_type], key) for key in keys if key}):
                only.setdefault(holder, set()).update(named)
    return {**asked, "only": only}


def _result(found: rag.Found) -> dict:
    return {
        "type": _TYPES[found.kind],
        "key": found.parent if found.kind == rag.CONVERSATION and found.parent else found.key,
        "score": found.cosine,
        # The proxy looks for an instruction's or a part's chunk in its current text: a window of it is found nowhere.
        "snippet": found.text if found.kind in _WHOLE_CHUNK else found.snippet or found.text,
        "title": found.title,
        "created_at": found.created_at,
        "client": str(found.meta.get("client") or ""),
        "matched_chunks": 1,
        "source_collection": "",
        # An item found both ways has its cosine, and is a semantic one to the apps.
        "match": "keyword" if found.cosine is None else "semantic",
    }


def _failed(customer_id: str, code: str, status: int, detail: Any) -> HTTPException:
    count("unified_search_failure_total", source=rag.SEARCH, code=code)
    logger.error("Unified search failed for customer=%s: %s", customer_id, code)
    return HTTPException(status_code=status, detail=detail)


@router.post("/search")
@track("vector_retrieval", source="search")
async def search(req: SearchRequest, request: Request):
    """
    The customer's items that match, by their words and by their meaning, one
    result for each item. `mode` says what they were found by: `keyword_only`
    is an account without an embedding key or a vector database, or one whose
    vendor or cluster did not answer. `part_failed` says that a part of the
    search failed: a caller that shows none of the results must not call that
    no match. An empty answer always means no match; a search out of time is a
    504, one that failed a 500, and 503 with SEARCH_UNAVAILABLE, at once, says
    that the index is not set up or its database is away. Callers own
    enrichment and visibility.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id or not req.query.strip():
        raise HTTPException(status_code=400, detail="customer_id and query are required")
    keys = (text for held in (req.allowed_from or {}).values() for holder, names in held.items() for text in (holder, *names))
    if not all(map(_is_text, (req.query, *keys))):
        raise HTTPException(status_code=400, detail="query and allowed_from have to be valid Unicode")
    asked: Mapping[str, Any] = _asked_of(req)
    if asked.get("only") == {}:
        return {"results": []}

    logger.info("Unified search: customer=%s kinds=%s query='%s'", req.customer_id, ",".join(asked["kinds"]),
                redact(req.query, 100))
    try:
        found = await off_loop.search(req.customer_id, _SEARCH_SECONDS, rag.search, req.customer_id, req.query,
                                      use=rag.SEARCH, **asked)
    except off_loop.SearchOutOfTime:
        raise _failed(req.customer_id, "out_of_time", 504, "Search timed out") from None
    except Exception as e:
        code = rag.code_of(e)
        if code == rag.NOT_READY:
            raise _failed(req.customer_id, code, 503, {"code": "SEARCH_UNAVAILABLE"}) from None
        raise _failed(req.customer_id, code, 500, "Search failed") from None
    logger.info("Unified search: %d result(s), %s", len(found.found), found.mode)
    return {"results": [_result(one) for one in found.found], "mode": found.mode, "part_failed": found.part_failed}
