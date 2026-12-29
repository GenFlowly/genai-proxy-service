"""POST /search from the unified index (ports.cloud.rag), in the answer's
present shape, and its comparison with today's."""
import logging
from typing import Any, Mapping, Optional

from fastapi import HTTPException

from content_logging import redact
from encoding_library.observability import count
from graph import off_loop
from ports.cloud import rag

logger = logging.getLogger(__name__)

# The request's data types and the index's kinds.
KINDS = {"conversation": rag.CONVERSATION, "memory": rag.MEMORY, "instructions": rag.INSTRUCTION, "parts": rag.PART}
_TYPES = {kind: data_type for data_type, kind in KINDS.items()}
_WHOLE_CHUNK = frozenset({rag.INSTRUCTION, rag.PART})
# Types an app may still ask for, of which the index holds nothing.
NOT_INDEXED = frozenset({"notes", "email"})


def asked_of(req) -> Optional[dict[str, Any]]:
    """What the request asks of the index, as ports.cloud.rag.search takes it;
    None when it cannot be told: the holders of allow-listed keys are missing,
    or only some of its types are allow-listed. An unknown type is a 400."""
    types = list(dict.fromkeys(t.strip().lower() for t in req.types)) if req.types else list(KINDS)
    if any(t not in KINDS and t not in NOT_INDEXED for t in types):
        raise HTTPException(status_code=400, detail={"code": "INVALID_BODY", "message": "types names an unknown type"})
    types = [t for t in types if t in KINDS]
    asked = {"kinds": [KINDS[t] for t in types], "top_n": max(1, req.top_n), "per_conversation": True}
    listed = [t for t in types if t in (req.allowed_keys or {})]
    if not listed:
        return asked
    if len(listed) < len(types) or any(t not in (req.allowed_from or {}) for t in listed):
        return None
    only: dict[str, set[tuple[str, str]]] = {}
    for data_type in listed:
        allowed = {key for key in req.allowed_keys[data_type] if key}
        for holder, keys in req.allowed_from[data_type].items():
            if holder and (named := allowed.intersection(keys)):
                only.setdefault(holder, set()).update((KINDS[data_type], key) for key in named)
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


async def answer(req, asked: Mapping[str, Any], seconds: float):
    """The response. `mode` says what it was found by; `keyword_only` is an
    account without an embedding key or a vector database, or one whose vendor
    or cluster did not answer. Out of time after `seconds`: a 504, never an empty answer."""
    if not asked["kinds"] or asked.get("only") == {}:
        return {"results": []}
    logger.info("Unified search: customer=%s kinds=%s query='%s'", req.customer_id, ",".join(asked["kinds"]),
                redact(req.query, 100))
    try:
        found = await off_loop.search(req.customer_id, seconds, rag.search, req.customer_id, req.query, use=rag.SEARCH, **asked)
    except off_loop.SearchOutOfTime:
        count("unified_search_failure_total", source=rag.SEARCH, code="out_of_time")
        logger.warning("Unified search out of time for customer=%s", req.customer_id)
        raise HTTPException(status_code=504, detail="Search timed out") from None
    except Exception as e:
        count("unified_search_failure_total", source=rag.SEARCH, code=rag.code_of(e))
        logger.error("Unified search failed for customer=%s: %s", req.customer_id, rag.code_of(e))
        raise HTTPException(status_code=500, detail="Search failed") from None
    logger.info("Unified search: %d result(s), %s", len(found.found), found.mode)
    return {"results": [_result(one) for one in found.found], "mode": found.mode, "part_failed": found.part_failed}


def compare(req, results: list[dict], embedded: Mapping[str, list[float]], models: Mapping[str, str]) -> None:
    """Counts how the unified index would have answered. `models` names the
    model of each collection."""
    if not rag.compares(rag.SEARCH):
        return
    try:
        asked = asked_of(req)
    except HTTPException:
        return
    if asked is None or not asked["kinds"] or asked.get("only") == {}:
        return
    before = [rag.Before(KINDS[r["type"]], r["key"], r["score"], models.get(r["source_collection"], ""))
              for r in results if r["type"] in KINDS]
    rag.compare(req.customer_id, req.query, before, use=rag.SEARCH, embedded=embedded, **asked)
