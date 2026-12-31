"""Search on the Mac host (UA-620): the proxy's /search, /instructions/search
and /parts/search in their response shapes, answered from the one index
(hosts/mac/search.py) by words and meaning for every space; and the
/engine/search routes Electron feeds the agent-data folder through and the
recall tools, the context pack and the Imported page search with.
"""
import json
from typing import Callable, Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from encoding_library.core.search.terms import snippet
from encoding_library.core.types import MODE_KEYWORD_ONLY

from hosts.mac import at_work, counters, keys, search, sync
from hosts.mac.embed_gateway import ACCOUNT_VENDORS
from hosts.mac.embedding import ModelRefused
from hosts.mac.identity import NOT_SIGNED_IN, PARTITION, identity_of
from hosts.mac.indexer import PAUSE_REASONS
from hosts.mac.rag import AGENT_DATA, AGENT_DATA_KINDS
from hosts.mac.threads import in_thread

router = APIRouter()

DEFAULT_LIMIT = 10
MAX_LIMIT = 50
PART_DEFAULT_LIMIT = 50
PART_MAX_LIMIT = 200
CHUNK_CANDIDATES = 100
INSTRUCTION_TOP_N = 25
SEARCH_TYPES = ("conversation", "memory")
PART_SCOPES = ("mine", "shared", "library", "all")
_SERVER_ONLY_PART_SCOPES = ("shared", "library")


def message(status: int, code: str, **params) -> JSONResponse:
    return JSONResponse({"code": code, **({"params": params} if params else {})}, status_code=status)


async def _searched(search_fn, *args):
    """The search's answer, or the response that says it could not be made."""
    try:
        return await in_thread(search_fn, *args)
    except search.SearchFailed:
        return message(502, "SEARCH_UNAVAILABLE")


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


def _latest_rows(account_id: str, tables: tuple[str, ...], id_field: str) -> list[dict]:
    best: dict[str, tuple[int, dict]] = {}
    for row in _rows(account_id, tables):
        snapshot = row.get("snapshot")
        body = {**row, **snapshot} if isinstance(snapshot, dict) else row
        item_id = body.get(id_field) or body.get("id")
        if not item_id or search.is_deleted(body):
            continue
        version = int(body.get("version") or 0)
        if item_id not in best or best[item_id][0] <= version:
            best[item_id] = (version, {k: v for k, v in body.items() if k != "snapshot"})
    out = [entry for _, entry in best.values()]
    out.sort(key=lambda b: str(b.get("updatedAt") or b.get("createdAt") or ""), reverse=True)
    return out


def _list(kind: str, account_id: str) -> list[dict]:
    if kind in _listers:
        return _listers[kind](account_id)
    if kind == "instruction":
        return _latest_rows(account_id, ("Instructions",), "instructionId")
    return _latest_rows(account_id, ("Parts", "CustomerParts"), "partId")


def _id_of(kind: str, entry: dict) -> Optional[str]:
    return entry.get("instructionId" if kind == "instruction" else "partId") or entry.get("id")


def _ranked(kind: str, account_id: str, query: str, limit: int) -> tuple[list[dict], Optional[str]]:
    """The latest items matching the query, best first, and the library's mode; a blank query lists them all."""
    listed = _list(kind, account_id)
    if not query.strip():
        return listed[:limit], None
    by_id = {_id_of(kind, entry): entry for entry in listed}
    found = search.index().find(query, account_id, kinds=[kind], top_n=limit * 4)
    out, seen = [], set()
    for hit in found.hits:
        item_id = hit.ref.key
        if item_id in seen or item_id not in by_id:
            continue
        seen.add(item_id)
        out.append(by_id[item_id])
        if len(out) >= limit:
            break
    return found.answer(out), found.mode


@router.get("/api/v1/instructions/search")
async def search_instructions(request: Request):
    ident = identity_of(request)
    query = request.query_params.get("q") or ""
    answer = await _searched(_ranked, "instruction", ident.partition, query, INSTRUCTION_TOP_N if query.strip() else 10_000)
    if isinstance(answer, JSONResponse):
        return answer
    return {"instructions": answer[0], "mode": answer[1]}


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
    answer = await _searched(_ranked, "part", ident.partition, request.query_params.get("q") or "", limit)
    if isinstance(answer, JSONResponse):
        return answer
    return {"parts": answer[0], "mode": answer[1]}


# --- /search: conversations and memories -----------------------------------------

def _conversation_visible(store, account_id: str, conversation_id: str, space: str) -> Optional[dict]:
    row = store.get_item(account_id, "Conversation", {"conversationId": conversation_id})
    if row is None or search.is_deleted(row):
        return None
    if ("build" if str(row.get("space") or "").lower() == "build" else "chat") != space:
        return None
    return row


def unified(account_id: str, query: str, types: list[str], space: str, limit: int) -> tuple[list[dict], Optional[str]]:
    kinds = []
    if "conversation" in types:
        kinds.append("conversation")
    if "memory" in types:
        kinds.append("memory")
    if not kinds:
        return [], None
    found = search.index().find(query, account_id, kinds=kinds, scopes=[space, None], top_n=CHUNK_CANDIDATES)
    store = _store()
    groups: dict[tuple[str, str], dict] = {}
    for hit in found.hits:
        key = (hit.ref.kind, hit.parent if hit.ref.kind == "conversation" else hit.ref.key)
        if key in groups:
            groups[key]["matchedChunks"] += 1
            continue
        groups[key] = {"hit": hit, "matchedChunks": 1}
    results = []
    for (kind, key), group in groups.items():
        hit = group["hit"]
        semantic = hit.vector_rank is not None
        result = {"type": kind, "key": key, "score": hit.cosine if semantic else None,
                  "matchedChunks": group["matchedChunks"], "createdAt": hit.created_at,
                  "match": "semantic" if semantic else "keyword"}
        if kind == "conversation":
            row = _conversation_visible(store, account_id, key, space)
            if row is None:
                continue
            result.update(title=(row.get("title") or "").strip() or None, snippet=snippet(hit.text, query))
        else:
            memory = store.get_item(account_id, "CustomerMemory", {"memoryId": key})
            if memory is None or not memory.get("text"):
                continue
            result.update(title=memory["text"], snippet=memory.get("category") or str(memory.get("kind") or "episodic").lower(),
                          createdAt=memory.get("createdAt") or hit.created_at)
        results.append(result)
        if len(results) >= limit:
            break
    return found.answer(results), found.mode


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
    answer = await _searched(unified, ident.partition, query, types, space, limit)
    if isinstance(answer, JSONResponse):
        return answer
    return {"results": answer[0], "mode": answer[1]}


# --- /engine/search: Electron's side ---------------------------------------------

def _agent_doc(kind: str, raw: dict) -> Optional[dict]:
    """What Index.put_agent_document takes, or None for a document that isn't one."""
    text = raw.get("text")
    if not isinstance(text, str):
        return None
    created_at = raw.get("createdAt") if isinstance(raw.get("createdAt"), str) else None
    workspace = raw.get("workspaceId")
    meta = {"vendor": raw.get("vendor"), "rev": raw.get("rev"), "title": raw.get("title")}
    if kind == "turn":
        conversation_id, seq = raw.get("conversationId"), raw.get("seq")
        if not isinstance(conversation_id, str) or not conversation_id or seq is None:
            return None
        return dict(kind=kind, key=f"{conversation_id}:{seq}", text=text, created_at=created_at, scope=workspace,
                    parent=conversation_id, meta={**meta, "sourceId": conversation_id, "sourceRef": str(seq)})
    path = raw.get("path")
    if not isinstance(path, str) or not path:
        return None
    return dict(kind=kind, key=path, text=text, created_at=created_at, scope=workspace, parent=None,
                meta={**meta, "sourceId": path, "sourceRef": "1"})


def _kind(body: dict) -> Optional[str]:
    kind = body.get("kind")
    return kind if kind in AGENT_DATA_KINDS else None


async def _json(request: Request) -> Optional[dict]:
    try:
        body = await request.json()
    except (ValueError, json.JSONDecodeError):
        return None
    return body if isinstance(body, dict) else None


@router.get("/engine/search/revs")
async def agent_revs(kind: str):
    if kind not in AGENT_DATA_KINDS:
        return message(400, "INVALID_BODY")

    revs = await in_thread(search.index().agent_revs, kind)
    return {"revs": {f"{kind}:{key}": rev for key, rev in revs.items()}}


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
            elif search.index().put_agent_document(**doc):
                out["changed"] += 1
            else:
                out["skipped"] += 1
        return out

    out = await in_thread(put)
    search.indexer().poke()
    return out


@router.post("/engine/search/keep")
async def agent_keep(request: Request):
    """The documents of a kind still in the folder; the others go."""
    body = await _json(request)
    kind = _kind(body or {})
    ids = (body or {}).get("ids")
    if kind is None or not isinstance(ids, list):
        return message(400, "INVALID_BODY")
    removed = await in_thread(search.index().keep_agent_documents, kind, [str(i) for i in ids])
    return {"removed": removed}


@router.post("/engine/search/query")
async def agent_query(request: Request):
    """Hybrid over the agent-data folder, within workspaces: the recall tools,
    the context pack and the Imported page."""
    body = await _json(request) or {}
    query = body.get("q")
    kinds = body.get("kinds") or list(AGENT_DATA_KINDS)
    workspaces = body.get("workspaceIds")
    if (not isinstance(query, str) or not isinstance(kinds, list) or any(k not in AGENT_DATA_KINDS for k in kinds)
            or (workspaces is not None and not isinstance(workspaces, list))):
        return message(400, "INVALID_BODY")
    limit = _limit(str(body.get("limit") or ""), 20, search.MAX_HITS)

    def run():
        found = search.index().find(query, AGENT_DATA, kinds=kinds, scopes=workspaces, top_n=limit)
        return {"mode": "keyword" if found.mode == MODE_KEYWORD_ONLY else "semantic", "hits": [
            {"kind": hit.ref.kind, "sourceId": hit.meta.get("sourceId"), "sourceRef": hit.meta.get("sourceRef"),
             "workspaceId": hit.scope, "vendor": hit.meta.get("vendor"), "createdAt": hit.created_at,
             "text": hit.text, "chunk": hit.ref.n, "score": hit.score,
             "keywordRank": hit.keyword_rank, "vectorRank": hit.vector_rank} for hit in found.answer(found.hits)]}

    return await _searched(run)


@router.get("/engine/search/status")
async def index_status():
    return {**await in_thread(search.indexer().status), "counters": counters.read()}


@router.post("/engine/search/pause")
async def index_pause(request: Request):
    """`offline`: without the internet only the partitions that a vendor's model embeds stand still."""
    body = await _json(request) or {}
    reasons, offline = body.get("reasons"), body.get("offline", search.index().models.offline)
    if not isinstance(reasons, list) or any(r not in PAUSE_REASONS for r in reasons) or not isinstance(offline, bool):
        return message(400, "INVALID_BODY")
    search.indexer().pause(reasons)
    if offline != search.index().models.offline:
        await in_thread(search.set_offline, offline)
    return await in_thread(search.indexer().status)


@router.put("/engine/search/model")
async def choose_model(request: Request):
    """The local model, by the id of one that is on this Mac."""
    model_id = (await _json(request) or {}).get("id")
    if not isinstance(model_id, str):
        return message(400, "INVALID_BODY")
    try:
        await in_thread(search.index().models.choose, model_id)
    except ModelRefused as e:
        return message(409, e.code)
    search.models_changed()
    return await in_thread(search.indexer().status)


def _embedding_setting(partition: str) -> dict:
    return {"useAccountKey": search.index().models.uses_account_key(partition),
            "hasKey": any(keys.has(partition, "embedding", vendor) for vendor in ACCOUNT_VENDORS)}


@router.get("/engine/partitions/{account_id}/embedding")
async def embedding_setting(account_id: str):
    if not PARTITION.match(account_id):
        return message(400, "INVALID_BODY")
    return await in_thread(_embedding_setting, account_id)


@router.put("/engine/partitions/{account_id}/embedding")
async def set_embedding_setting(account_id: str, request: Request):
    """The account's "Use my embedding key on this Mac". Which account it is comes from Electron, in the signed path."""
    from hosts.mac.sync import embedding as account_embedding

    on = (await _json(request) or {}).get("useAccountKey")
    if not PARTITION.match(account_id) or not isinstance(on, bool):
        return message(400, "INVALID_BODY")
    if sync.is_leaving(account_id):
        return message(409, NOT_SIGNED_IN)
    try:
        await in_thread(search.index().models.use_account_key, account_id, on)
    except ModelRefused as e:
        return message(409, e.code)
    if on:
        with at_work.current().waiting():
            await account_embedding.account_model().settle(account_id)
    else:
        search.models_changed()
    return await in_thread(_embedding_setting, account_id)


@router.post("/engine/search/reindex")
async def index_now():
    totals = await in_thread(search.indexer().reconcile)
    search.indexer().poke()
    return totals
