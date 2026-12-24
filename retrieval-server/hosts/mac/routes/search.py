"""Search on the Mac host (UA-620): the proxy's /search, /instructions/search
and /parts/search in their response shapes, answered from the one index
(hosts/mac/search.py) by words and meaning for every space; and the
/engine/search routes Electron feeds the agent-data folder through and the
recall tools, the context pack and the Imported page search with.
"""
import asyncio
import json
from typing import Callable, Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from hosts.mac import search
from hosts.mac.identity import identity_of

router = APIRouter()

DEFAULT_LIMIT = 10
MAX_LIMIT = 50
PART_DEFAULT_LIMIT = 50
PART_MAX_LIMIT = 200
CHUNK_CANDIDATES = 100
INSTRUCTION_TOP_N = 25
SEARCH_TYPES = ("conversation", "notes", "memory")
PART_SCOPES = ("mine", "shared", "library", "all")
_SERVER_ONLY_PART_SCOPES = ("shared", "library")


def message(status: int, code: str, **params) -> JSONResponse:
    return JSONResponse({"code": code, **({"params": params} if params else {})}, status_code=status)


def _limit(raw: Optional[str], default: int, top: int) -> int:
    try:
        value = int(raw) if raw not in (None, "") else default
    except ValueError:
        value = default
    return max(1, min(top, value))


def _store():
    import ports

    return ports.installed("storage")


# --- listers: what a blank query lists, and what a hit becomes ------------------
# The item layer registers its own list functions (the latest version of each,
# in the list route's shape) with register_lister; these read the store's rows.

Lister = Callable[[str], list[dict]]
_listers: dict[str, Lister] = {}


def register_lister(kind: str, lister: Lister) -> None:
    """lister(account_id) -> the latest version of each item, newest first, as
    the item's list route answers it; an item's id is its `id` or
    `instructionId` / `partId`."""
    _listers[kind] = lister


def _rows(account_id: str, tables: tuple[str, ...]) -> list[dict]:
    store = _store()
    rows: list[dict] = []
    for table in tables:
        try:
            rows += store.query(account_id, table)
        except ValueError:
            continue
    return rows


def _latest_rows(account_id: str, tables: tuple[str, ...], extractor) -> list[dict]:
    best: dict[str, tuple[int, dict]] = {}
    for row in _rows(account_id, tables):
        doc = extractor(row)
        if doc is None:
            continue
        body = search._body(row)
        version = int(body.get("version") or 0)
        if doc.doc_id not in best or best[doc.doc_id][0] <= version:
            best[doc.doc_id] = (version, {k: v for k, v in body.items() if k != "snapshot"})
    out = [entry for _, entry in best.values()]
    out.sort(key=lambda b: str(b.get("updatedAt") or b.get("createdAt") or ""), reverse=True)
    return out


def _list(kind: str, account_id: str) -> list[dict]:
    if kind in _listers:
        return _listers[kind](account_id)
    if kind == "instruction":
        return _latest_rows(account_id, ("Instructions",), search._instruction_doc)
    return _latest_rows(account_id, ("Parts", "CustomerParts"), search._part_doc)


def _id_of(kind: str, entry: dict) -> Optional[str]:
    return entry.get("instructionId" if kind == "instruction" else "partId") or entry.get("id")


def _ranked(kind: str, account_id: str, query: str, limit: int) -> list[dict]:
    """The latest items matching the query, best first; a blank query lists them all."""
    listed = _list(kind, account_id)
    if not query.strip():
        return listed[:limit]
    by_id = {_id_of(kind, entry): entry for entry in listed}
    hits, _ = search.index().hybrid(query, [account_id], kinds=[kind], limit=limit * 4, candidates=CHUNK_CANDIDATES)
    out, seen = [], set()
    for hit in hits:
        item_id = hit.doc_id.split(":", 1)[1]
        if item_id in seen or item_id not in by_id:
            continue
        seen.add(item_id)
        out.append(by_id[item_id])
        if len(out) >= limit:
            break
    return out


@router.get("/api/v1/instructions/search")
async def search_instructions(request: Request):
    ident = identity_of(request)
    query = request.query_params.get("q") or ""
    found = await asyncio.to_thread(_ranked, "instruction", ident.partition, query,
                                    INSTRUCTION_TOP_N if query.strip() else 10_000)
    return {"instructions": found}


@router.get("/api/v1/parts/search")
async def search_parts(request: Request):
    ident = identity_of(request)
    raw = request.query_params.get("scope")
    scope = raw.strip().lower() if raw and raw.strip() else "mine"
    if scope not in PART_SCOPES:
        return message(400, "PART_SCOPE_UNKNOWN", scope=raw or "")
    if scope in _SERVER_ONLY_PART_SCOPES:
        return {"parts": []}
    limit = _limit(request.query_params.get("limit"), PART_DEFAULT_LIMIT, PART_MAX_LIMIT)
    found = await asyncio.to_thread(_ranked, "part", ident.partition, request.query_params.get("q") or "", limit)
    return {"parts": found}


# --- /search: conversations, notes and memories --------------------------------

def _conversation_visible(store, account_id: str, conversation_id: str, space: str) -> Optional[dict]:
    row = store.get_item(account_id, "Conversation", {"conversationId": conversation_id})
    if row is None or search._deleted(row):
        return None
    if ("build" if str(row.get("space") or "").lower() == "build" else "chat") != space:
        return None
    return row


def unified(account_id: str, query: str, types: list[str], space: str, limit: int) -> list[dict]:
    kinds = []
    if "conversation" in types:
        kinds.append("message")
    if "memory" in types:
        kinds.append("memory")
    if "notes" in types:
        kinds.append("note")
    if not kinds:
        return []
    accounts = [account_id] + ([search.AGENT_DATA] if "note" in kinds else [])
    hits, mode = search.index().hybrid(query, accounts, kinds=kinds, limit=CHUNK_CANDIDATES,
                                       candidates=CHUNK_CANDIDATES)
    store = _store()
    groups: dict[tuple[str, str], dict] = {}
    for hit in hits:
        if hit.kind == "message":
            key = ("conversation", hit.parent)
        elif hit.kind == "memory":
            key = ("memory", hit.doc_id.split(":", 1)[1])
        else:
            key = ("notes", hit.doc_id.split(":", 1)[1])
        if key in groups:
            groups[key]["matchedChunks"] += 1
            continue
        groups[key] = {"hit": hit, "matchedChunks": 1}
    results = []
    for (kind, key), group in groups.items():
        hit = group["hit"]
        semantic = mode == "semantic" and hit.vector_rank is not None
        result = {"type": kind, "key": key, "score": hit.cosine if semantic else None,
                  "matchedChunks": group["matchedChunks"], "createdAt": hit.created_at,
                  "match": "semantic" if semantic else "keyword"}
        if kind == "conversation":
            row = _conversation_visible(store, account_id, key, space)
            if row is None:
                continue
            result.update(title=(row.get("title") or "").strip() or None, snippet=search.snippet(hit.text, query))
        elif kind == "memory":
            memory = store.get_item(account_id, "CustomerMemory", {"memoryId": key})
            if memory is None or not memory.get("text"):
                continue
            result.update(title=memory["text"], snippet=memory.get("category") or str(memory.get("kind") or "episodic").lower(),
                          createdAt=memory.get("createdAt") or hit.created_at)
        else:
            meta = search.index().doc_meta(search.AGENT_DATA, hit.doc_id) or {}
            result.update(title=meta.get("title") or None, snippet=search.snippet(hit.text, query))
        results.append(result)
        if len(results) >= limit:
            break
    return results


@router.get("/api/v1/search")
async def unified_search(request: Request):
    ident = identity_of(request)
    query = (request.query_params.get("q") or "").strip()
    if not query:
        return message(400, "MISSING_PARAMETER", name="q")
    raw_space = request.query_params.get("space")
    space = (raw_space or "chat").strip() or "chat"
    if space not in ("chat", "build"):
        return message(400, "SPACE_INVALID", space=raw_space)
    raw_types = request.query_params.get("types")
    types = [t.strip().lower() for t in (raw_types or "").split(",") if t.strip()] or list(SEARCH_TYPES)
    limit = _limit(request.query_params.get("limit"), DEFAULT_LIMIT, MAX_LIMIT)
    results = await asyncio.to_thread(unified, ident.partition, query, types, space, limit)
    return {"results": results}


# --- /engine/search: Electron's side ---------------------------------------------

def _agent_doc(kind: str, raw: dict) -> Optional[search.Doc]:
    text = raw.get("text")
    if not isinstance(text, str):
        return None
    workspace = raw.get("workspaceId")
    meta = {"vendor": raw.get("vendor"), "rev": raw.get("rev"), "title": raw.get("title")}
    if kind == "turn":
        conversation_id, seq = raw.get("conversationId"), raw.get("seq")
        if not isinstance(conversation_id, str) or not conversation_id or seq is None:
            return None
        return search.Doc(f"turn:{conversation_id}:{seq}", "turn", text, raw.get("createdAt"), scope=workspace,
                          parent=conversation_id, meta={**meta, "sourceId": conversation_id, "sourceRef": str(seq)})
    path = raw.get("path")
    if not isinstance(path, str) or not path:
        return None
    return search.Doc(f"note:{path}", "note", text, raw.get("createdAt"), scope=workspace, note=True,
                      meta={**meta, "sourceId": path, "sourceRef": "1"})


def _kind(body: dict) -> Optional[str]:
    kind = body.get("kind")
    return kind if kind in search.AGENT_DATA_KINDS else None


async def _json(request: Request) -> Optional[dict]:
    try:
        body = await request.json()
    except (ValueError, json.JSONDecodeError):
        return None
    return body if isinstance(body, dict) else None


@router.get("/engine/search/revs")
async def agent_revs(kind: str):
    if kind not in search.AGENT_DATA_KINDS:
        return message(400, "INVALID_BODY")

    def revs():
        rows = search.index().db.conn().execute(
            "SELECT doc_id, json_extract(meta, '$.rev') FROM search_docs WHERE account_id = ? AND kind = ?",
            (search.AGENT_DATA, kind)).fetchall()
        return {r[0]: r[1] for r in rows}

    return {"revs": await asyncio.to_thread(revs)}


@router.post("/engine/search/documents")
async def agent_documents(request: Request):
    body = await _json(request)
    kind = _kind(body or {})
    documents = (body or {}).get("documents")
    if kind is None or not isinstance(documents, list):
        return message(400, "INVALID_BODY")

    def put():
        out = {"changed": 0, "skipped": 0, "refused": 0}
        for raw in documents:
            doc = _agent_doc(kind, raw) if isinstance(raw, dict) else None
            if doc is None:
                out["refused"] += 1
            elif search.index().put(search.AGENT_DATA, doc) is None:
                out["skipped"] += 1
            else:
                out["changed"] += 1
        return out

    out = await asyncio.to_thread(put)
    search.indexer()._poke()
    return out


@router.post("/engine/search/keep")
async def agent_keep(request: Request):
    """The documents of a kind still in the folder; the others go."""
    body = await _json(request)
    kind = _kind(body or {})
    ids = (body or {}).get("ids")
    if kind is None or not isinstance(ids, list):
        return message(400, "INVALID_BODY")
    prefix = f"{kind}:"
    removed = await asyncio.to_thread(search.index().keep_only, search.AGENT_DATA, kind,
                                      [prefix + str(i) for i in ids])
    return {"removed": removed}


@router.post("/engine/search/query")
async def agent_query(request: Request):
    """Hybrid over the agent-data folder, within workspaces: the recall tools,
    the context pack and the Imported page."""
    body = await _json(request) or {}
    query = body.get("q")
    kinds = body.get("kinds") or list(search.AGENT_DATA_KINDS)
    workspaces = body.get("workspaceIds")
    if (not isinstance(query, str) or not isinstance(kinds, list) or any(k not in search.AGENT_DATA_KINDS for k in kinds)
            or (workspaces is not None and not isinstance(workspaces, list))):
        return message(400, "INVALID_BODY")
    limit = _limit(str(body.get("limit") or ""), 20, search.MAX_HITS)

    def run():
        hits, mode = search.index().hybrid(query, [search.AGENT_DATA], kinds=kinds, scopes=workspaces,
                                           limit=limit, candidates=max(limit, search.CANDIDATES))
        out = []
        for hit in hits:
            meta = search.index().doc_meta(search.AGENT_DATA, hit.doc_id) or {}
            out.append({"kind": hit.kind, "sourceId": meta.get("sourceId"), "sourceRef": meta.get("sourceRef"),
                        "workspaceId": hit.scope, "vendor": meta.get("vendor"), "createdAt": hit.created_at,
                        "text": hit.text, "chunk": hit.chunk, "score": hit.score,
                        "keywordRank": hit.keyword_rank, "vectorRank": hit.vector_rank})
        return {"mode": mode, "hits": out}

    return await asyncio.to_thread(run)


@router.get("/engine/search/status")
async def index_status():
    return await asyncio.to_thread(search.indexer().status)


@router.post("/engine/search/pause")
async def index_pause(request: Request):
    body = await _json(request) or {}
    reasons = body.get("reasons")
    if not isinstance(reasons, list) or any(r not in search.PAUSE_REASONS for r in reasons):
        return message(400, "INVALID_BODY")
    search.indexer().pause(reasons)
    return await asyncio.to_thread(search.indexer().status)


@router.post("/engine/search/reindex")
async def index_now():
    indexer = search.indexer()
    totals = await asyncio.to_thread(indexer.reconcile)
    indexer._poke()
    return totals
