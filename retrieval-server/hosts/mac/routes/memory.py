"""Memory on the Mac host (UA-619): the proxy's /memories* routes and
/conversation/learned-facts in their shapes (MemoryActivity.kt), over
hosts/mac/memory.py, so the Memory page works as This Mac unchanged."""
import asyncio
import json

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from hosts.mac import keys, memory
from hosts.mac.identity import identity_of

router = APIRouter(prefix="/api/v1")

NEEDS_KEY = "MEMORY_NEEDS_KEY"


def _notice(partition: str) -> dict:
    """What the page says next to the list or a reply's learned facts: nothing is learned on
    this Mac until a vendor key is in the vault (memory.pick_model finds none)."""
    return {} if keys.any_llm_key(partition) else {"notice": {"code": NEEDS_KEY}}


def _refused(error: memory.MemoryRefused) -> JSONResponse:
    return JSONResponse({"code": error.code, **({"params": error.params} if error.params else {})},
                        status_code=error.status)


async def _run(call, *args):
    try:
        return await asyncio.to_thread(call, *args)
    except memory.MemoryRefused as error:
        return _refused(error)


async def _body(request: Request):
    try:
        body = await request.json()
    except (ValueError, json.JSONDecodeError):
        return None
    return body if isinstance(body, dict) else None


def _invalid() -> JSONResponse:
    return JSONResponse({"code": "INVALID_REQUEST_BODY"}, status_code=400)


@router.get("/memories")
async def list_memories(request: Request):
    ident = identity_of(request)
    found = await _run(memory.service().list, ident.partition)
    if isinstance(found, JSONResponse):
        return found
    return {"memories": found, **await asyncio.to_thread(_notice, ident.partition)}


@router.post("/memories")
async def create_memory(request: Request):
    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return _invalid()
    made = await _run(memory.service().create, ident.partition, body)
    return made if isinstance(made, JSONResponse) else {"memory": made}


@router.delete("/memories")
async def delete_all(request: Request):
    ident = identity_of(request)
    deleted = await _run(memory.service().delete_all, ident.partition)
    return deleted if isinstance(deleted, JSONResponse) else {"status": "success", "deleted": deleted}


@router.get("/memories/{memory_id}")
async def memory_detail(memory_id: str, request: Request):
    return await _run(memory.service().detail, identity_of(request).partition, memory_id)


@router.put("/memories/{memory_id}")
async def edit_memory(memory_id: str, request: Request):
    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return _invalid()
    edited = await _run(memory.service().edit, ident.partition, memory_id, body)
    return edited if isinstance(edited, JSONResponse) else {"memory": edited}


@router.delete("/memories/{memory_id}")
async def delete_memory(memory_id: str, request: Request):
    ident = identity_of(request)
    project_id = request.query_params.get("projectId") or None
    deleted = await _run(memory.service().delete, ident.partition, memory_id, project_id)
    return deleted if isinstance(deleted, JSONResponse) else {"status": "success", "deleted": deleted}


@router.post("/memories/{memory_id}/move")
async def move_memory(memory_id: str, request: Request):
    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return _invalid()
    moved = await _run(memory.service().move, ident.partition, memory_id, body)
    return moved if isinstance(moved, JSONResponse) else {"memory": moved}


@router.post("/memories/{memory_id}/copy")
async def copy_memory(memory_id: str, request: Request):
    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return _invalid()
    copied = await _run(memory.service().copy, ident.partition, memory_id, body)
    return copied if isinstance(copied, JSONResponse) else {"memory": copied}


@router.get("/memories/{memory_id}/usage")
async def memory_usage(memory_id: str, request: Request):
    ident = identity_of(request)
    try:
        limit = int(request.query_params.get("limit") or 25)
    except ValueError:
        limit = 25
    return await _run(memory.service().usage_page, ident.partition, memory_id, limit,
                      request.query_params.get("cursor") or None)


@router.get("/memories/{memory_id}/inference/{run_id}")
async def memory_inference(memory_id: str, run_id: str, request: Request):
    return await _run(memory.service().inference, identity_of(request).partition, memory_id, run_id)


@router.get("/conversation/learned-facts")
async def learned_facts(request: Request):
    ident = identity_of(request)
    conversation_id = request.query_params.get("conversationId")
    message_id = request.query_params.get("messageId")
    if not conversation_id or not message_id:
        return JSONResponse({"code": "MISSING_PARAMETER", "params": {"name": "conversationId, messageId"}},
                            status_code=400)
    facts = await _run(memory.service().learned_facts, ident.partition, conversation_id, message_id)
    if isinstance(facts, JSONResponse) or facts.get("status") != "done":
        return facts
    return {**facts, **await asyncio.to_thread(_notice, ident.partition)}
