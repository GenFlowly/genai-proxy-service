import asyncio
import logging
import time
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

import durable_runtime
import service_auth

from content_logging import LOG_USER_CONTENT
from graph import messages
from graph.dynamic_graph import get_or_build_graph
from graph.graph_loader import get_graph_and_nodes_by_id
from graph.image_normalize import ImageNormalizationError
from graph.other_keys import OtherKeyUsage
from models import ExecuteAgentGraphRequest, RetrieveRequest
from routes import attachment_keys
from routes.body_keys import refuse_body_key
from streaming import key_failure, log_stream_failure, model_is_gone, stream_response
from turn_setup import (  # noqa: F401  (the durable workflows and tests import them from here)
    _FALLBACK_CONFIG,
    _FALLBACK_MEMORY_NODE_ID,
    _FALLBACK_NODE_ID,
    _FALLBACK_NODE_TYPE,
    _build_agent_graph_state,
    _build_node_configs,
    _build_state,
    _direct_graph,
    _enabled_builtin_tools,
    _get_fallback_graph,
    _prepare_agent_node_configs,
    _render_agent_variables,
    _resolve_graph,
    _tools_step_tools,
)

logger = logging.getLogger(__name__)

router = APIRouter()


@router.post("/retrieve")
async def retrieve(req: RetrieveRequest, request: Request):
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    attachment_keys.refuse_unowned(req.customer_id, *attachment_keys.request_keys(req))
    refuse_body_key(req.llm_credentials, source="retrieve", vendor=req.llm_provider)
    # Anchor for the "thinking" duration: request receipt → first generated token
    request_start = time.monotonic()
    logger.info(
        "Incoming /retrieve — customer=%s client=%s provider=%s stream=%s agentic=%s "
        "has_system_prompt=%s system_prompt_len=%d",
        req.customer_id,
        req.client,
        req.llm_provider,
        req.stream,
        req.agentic,
        bool(req.system_prompt),
        len(req.system_prompt) if req.system_prompt else 0,
    )
    if LOG_USER_CONTENT:
        logger.info(
            "Incoming /retrieve content — query='%s' system_prompt=%r",
            req.raw_data.query_data[:80],
            req.system_prompt,
        )

    if req.response_schema and req.tools:
        raise HTTPException(
            status_code=400,
            detail="response_schema and tools are mutually exclusive — structured output "
                   "reserves the vendor's tool/format channel for the schema",
        )

    if req.agentic:
        graph, node_type_map, node_name_map, node_configs, streaming_nodes, max_iterations = await asyncio.to_thread(
            _resolve_graph, req.customer_id, req.graph_id)
    else:
        graph, node_type_map, node_name_map, node_configs, streaming_nodes, max_iterations = _direct_graph()
    builtin_tools = _enabled_builtin_tools(node_type_map, node_configs)
    state = _build_state(req, node_configs, builtin_tools, _tools_step_tools(node_type_map, node_configs))
    run_config = {"recursion_limit": max_iterations}

    if req.stream:
        logger.info("Returning StreamingResponse for customer=%s", req.customer_id)
        return StreamingResponse(
            # should_stop: a user cancel reaches here as the proxy dropping this
            # connection — poll for it so the remaining graph steps are skipped.
            stream_response(state, graph=graph, node_type_map=node_type_map, node_name_map=node_name_map, streaming_nodes=streaming_nodes, recursion_limit=max_iterations, request_start=request_start, structured_output=bool(req.response_schema), builtin_tool_names=set(builtin_tools), should_stop=request.is_disconnected),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    logger.info("Invoking graph (non-streaming) for customer=%s", req.customer_id)
    try:
        on_other_keys = OtherKeyUsage()
        result = await graph.ainvoke(state, config={**run_config, "callbacks": [on_other_keys]})
        usage = on_other_keys.add_to(result.get("usage", {}))
        logger.info(
            "Graph completed (non-streaming) — has_response=%s error=%s "
            "input_tokens=%s output_tokens=%s total_tokens=%s",
            bool(result.get("generated_response")),
            result.get("error"),
            usage.get("input_tokens"),
            usage.get("output_tokens"),
            usage.get("total_tokens"),
        )
        return JSONResponse({
            "customer_id": result["customer_id"],
            "generated_response": result.get("generated_response"),
            "tool_calls": result.get("tool_calls"),
            "generated_artifacts": result.get("generated_artifacts", []),
            "retrieval_results": result.get("ranked_results") or result.get("retrieval_results", []),
            # Numbered to match the [n] citation markers the response generator
            # emits when a WEB_SEARCH node ran (see _build_web_context).
            "web_search_results": result.get("web_search_results", []),
            "rewritten_query": result.get("rewritten_query"),
            "error": result.get("error"),
            "usage": usage,
        })
    except ImageNormalizationError as e:
        # A user-input problem (unsupported / unreadable / too large attachment),
        # not a server failure: the message is a user-facing sentence.
        logger.warning("Attachment could not be prepared (non-streaming): %s", e)
        raise HTTPException(
            status_code=422,
            detail={"error_type": "attachment_error", "message": str(e), **_coded(e)},
        )
    except Exception as e:
        said = key_failure(e)
        log_stream_failure(e, said or "graph", "Graph invocation")
        raise HTTPException(status_code=500, detail={**messages.safe_detail(e, "ENGINE_GRAPH_FAILED"), "key_failure": said})


def _coded(e: ImageNormalizationError) -> dict:
    """The code and params the apps translate an attachment error by."""
    return {"code": e.code, **({"params": e.params} if e.params else {})}


@router.post("/execute-agent-graph")
async def execute_agent_graph(req: ExecuteAgentGraphRequest, request: Request):
    """
    Execute a specific agent graph (request agents — titles, personas, memory
    extraction, …) through the same LangGraph runtime that serves customer
    chat, so multi-node request agents genuinely run as graphs. The caller
    supplies the provider (failover stays in the proxy server) and
    reads the final state's generated_response.

    durable=true runs the execution as a DBOS workflow (runs.request_agent_run)
    when the durable runtime is up: exactly-once LLM steps. Runtime down →
    degrade to the plain in-process path.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    refuse_body_key(req.llm_credentials, source="agent_graph", vendor=req.llm_provider)
    graph_data = await asyncio.to_thread(get_graph_and_nodes_by_id, req.graph_id)
    if graph_data is None:
        raise HTTPException(status_code=404, detail=f"graph {req.graph_id} not found")

    if req.durable and durable_runtime.is_ready():
        # Late import: runs.py imports this module at load, so a module-level
        # import here would be circular.
        import runs as runs_module

        run_id = f"ra-{uuid4()}"
        run_input = req.model_dump(exclude={"llm_credentials"})
        logger.info(
            "Executing agent graph %s DURABLY for customer=%s (run_id=%s, provider=%s)",
            req.graph_id, req.customer_id, run_id, req.llm_provider,
        )
        try:
            result = await runs_module.run_request_agent(run_id, run_input)
            return JSONResponse(result)
        except Exception as e:
            log_stream_failure(e, "graph", f"Durable agent graph {req.graph_id}")
            raise HTTPException(status_code=500, detail=messages.safe_detail(e, "ENGINE_GRAPH_FAILED"))

    graph_record, nodes = graph_data
    graph, max_iterations = get_or_build_graph(f"graph#{req.graph_id}", graph_record, nodes)
    node_configs, response_prompt = await asyncio.to_thread(
        _prepare_agent_node_configs, nodes, req.variables, req.customer_id, graph_record.get("customerId"))
    state = _build_agent_graph_state(req, node_configs, response_prompt)

    logger.info(
        "Executing agent graph %s for customer=%s (%d node(s), provider=%s)",
        req.graph_id, req.customer_id, len(nodes), req.llm_provider,
    )
    try:
        on_other_keys = OtherKeyUsage()
        result = await graph.ainvoke(state, config={"recursion_limit": max_iterations, "callbacks": [on_other_keys]})
        return JSONResponse({
            "generated_response": result.get("generated_response"),
            "error": result.get("error"),
            "usage": on_other_keys.add_to(result.get("usage", {})),
        })
    except Exception as e:
        said = key_failure(e)
        log_stream_failure(e, said or "graph", f"Agent graph {req.graph_id}")
        raise HTTPException(status_code=500, detail={
            **messages.safe_detail(e, "ENGINE_GRAPH_FAILED"),
            "model_gone": model_is_gone(e, req.llm_model),
            "key_failure": said,
        })
