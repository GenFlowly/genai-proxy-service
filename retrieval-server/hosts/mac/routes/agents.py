"""Agent routes (GraphService, AgentSpecService, the test runs), the helper
library (HelperService) and the default actions (GET /request-agents)."""
import asyncio

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)


def _author(request: Request) -> str:
    ident = common.identity(request)
    return (ident.user or {}).get("id") or ident.partition


async def _run(fn, *args, status: int = 200, **kwargs):
    """`fn` in a worker thread: its value as JSON (no body for 204), a refusal as its
    code, an agent with issues as the proxy's AgentValidationErrorResponse, and edges
    the validator can't read as the proxy's 400 INVALID_REQUEST with the reason."""
    from items import agent_validation
    from items.common import Refused

    try:
        value = await asyncio.to_thread(fn, *args, **kwargs)
    except Refused as refused:
        return JSONResponse(refused.body(), status_code=refused.status)
    except agent_validation.Invalid as invalid:
        return JSONResponse(agent_validation.error_body(invalid.issues), status_code=400)
    except agent_validation.Malformed as malformed:
        return JSONResponse({"code": "INVALID_REQUEST", "detail": malformed.message}, status_code=400)
    if status == 204:
        return Response(status_code=204)
    return JSONResponse(value, status_code=status)


def _ctx(request: Request):
    return common.storage(), common.identity(request).partition


# --- agents -----------------------------------------------------------------

@router.get("/agents")
async def listing(request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.listing, storage, account, common.query(request, "category"))


@router.post("/agents/graph")
async def create(request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.create, storage, account, await common.body(request), author_id=_author(request))


@router.post("/agents/spec")
async def spec(request: Request):
    from items import agent_spec

    storage, account = _ctx(request)
    return await _run(agent_spec.render_request, storage, account, await common.body(request))


@router.post("/agents/check")
async def check(request: Request):
    from items import agent_spec

    storage, account = _ctx(request)
    return await _run(agent_spec.check_request, storage, account, await common.body(request))


@router.post("/agents/validate")
async def validate(request: Request):
    from items import agent_spec

    storage, account = _ctx(request)
    return await _run(agent_spec.validate_request, storage, account, await common.body(request))


@router.post("/agents/import")
async def import_spec(request: Request):
    from items import agent_spec

    storage, account = _ctx(request)
    return await _run(agent_spec.import_request, storage, account, await common.body(request), author_id=_author(request))


@router.get("/agents/{graph_id}")
async def get(graph_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.get_agent, storage, account, graph_id)


@router.put("/agents/{graph_id}")
async def update(graph_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.update_agent, storage, account, graph_id, await common.body(request),
                      author_id=_author(request))


@router.delete("/agents/{graph_id}")
async def delete(graph_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.delete_agent, storage, account, graph_id, status=204)


@router.post("/agents/{graph_id}/fork")
async def fork(graph_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.fork_agent, storage, account, graph_id, author_id=_author(request), status=201)


@router.get("/agents/{graph_id}/validation")
async def validation(graph_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.validation_of, storage, account, graph_id)


@router.get("/agents/{graph_id}/export")
async def export(graph_id: str, request: Request):
    from items import agent_spec
    from items.common import Refused

    storage, account = _ctx(request)
    try:
        out = await asyncio.to_thread(agent_spec.export, storage, account, graph_id,
                                      request.query_params.get("format") or "yaml")
    except Refused as refused:
        return JSONResponse(refused.body(), status_code=refused.status)
    return Response(out["text"], media_type=out["contentType"],
                    headers={"Content-Disposition": f'attachment; filename="{out["filename"]}"'})


# --- Try it ---------------------------------------------------------------------

@router.post("/agents/{graph_id}/test-runs")
async def start_test_run(graph_id: str, request: Request):
    """A Try it run of the agent, as generate-text-stream with testRun starts it."""
    from fastapi.responses import StreamingResponse

    from hosts.mac import turns
    from items import agents
    from items.common import Refused
    from turn_semantics.turn import TurnRefused

    storage, account = _ctx(request)
    ident = common.identity(request)
    try:
        body = await asyncio.to_thread(agents.test_run_body, storage, account, graph_id, await common.body(request))
        turn = await turns.start_turn(ident, body, body.get("aiConfig") or {})
    except Refused as refused:
        return JSONResponse(refused.body(), status_code=refused.status)
    except TurnRefused as refused:
        return JSONResponse(refused.body(), status_code=refused.status)
    prompt = body.get("prompt") if isinstance(body.get("prompt"), dict) else {}
    turns.keep_test_run(turn, graph_id, str(prompt.get("prompt") or ""))
    return StreamingResponse(turns.relay_run(turn.run_id, 0, request), media_type="text/plain; charset=utf-8",
                             headers=turn.headers())


@router.get("/agents/{graph_id}/test-runs")
async def test_runs(graph_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.test_runs, storage, account, graph_id)


@router.delete("/agents/{graph_id}/test-runs")
async def delete_test_runs(graph_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(lambda: (agents.test_runs(storage, account, graph_id),
                               agents.delete_all_test_runs(storage, account, graph_id))[1])


@router.get("/agents/{graph_id}/test-runs/{run_id:path}")
async def test_run(graph_id: str, run_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.test_run, storage, account, graph_id, run_id)


@router.delete("/agents/{graph_id}/test-runs/{run_id:path}")
async def delete_test_run(graph_id: str, run_id: str, request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.delete_test_run, storage, account, graph_id, run_id, status=204)


# --- helpers and default actions ---------------------------------------------------

@router.get("/helpers")
async def helpers_listing(request: Request):
    from items import helpers

    storage, account = _ctx(request)
    return await _run(helpers.listing, storage, account)


@router.post("/helpers")
async def helper_create(request: Request):
    from items import helpers

    storage, account = _ctx(request)
    return await _run(helpers.create, storage, account, await common.body(request))


@router.get("/helpers/{helper_id}")
async def helper_get(helper_id: str, request: Request):
    from items import helpers

    storage, account = _ctx(request)
    return await _run(helpers.get, storage, account, helper_id)


@router.put("/helpers/{helper_id}")
async def helper_update(helper_id: str, request: Request):
    from items import helpers

    storage, account = _ctx(request)
    return await _run(helpers.update, storage, account, helper_id, await common.body(request))


@router.delete("/helpers/{helper_id}")
async def helper_delete(helper_id: str, request: Request):
    from items import helpers

    storage, account = _ctx(request)
    return await _run(helpers.delete, storage, account, helper_id, status=204)


@router.get("/request-agents")
async def request_agents(request: Request):
    from items import agents

    storage, account = _ctx(request)
    return await _run(agents.request_agents, storage, account)
