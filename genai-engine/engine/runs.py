"""
Durable agent runs — the DBOS workflow that drives a checkpointer-bound graph
(see DURABLE_AGENTS_DBOS_PLAN §5.4).

One `agent_run` workflow per run:
  * rebuilds the customer's graph as the DURABLE (checkpointer-bound) variant,
  * builds the initial RetrievalState WITHOUT credentials — nodes resolve BYOK
    keys from DynamoDB by customer_id (graph.credentials.credentials_for), so no
    secret is ever written to a checkpoint or a DBOS input/output (§5.5),
  * streams graph events (reusing streaming.stream_events_dicts — the exact same
    event protocol as /retrieve) and appends them to the run_events channel
    (event_writer: many at once while the database is slow) so the SSE endpoint
    can tail / reattach,
  * returns a summary read back from the checkpointed final state.

Durability: DBOS re-invokes agent_run after a crash/redeploy, and agent_run
empties the run's checkpoint thread and hands the graph its input again, so
LangGraph runs it from START: every node body runs again and re-publishes its
events after `run_restarted`. Only DBOS steps replay their recorded results
instead of running: LLM calls (`llm_invoke`), tool calls (`tool_call:<name>`,
graph/nodes/tool_executor.py), child workflows and DBOS.recv. So anything with
a side effect must be a DBOS step, or idempotent on its own (a Coding agent
job's id is derived from the run and step). A step cut off by the crash has no
record and runs again.

Resuming from the LangGraph checkpoint instead (feeding the graph None) is not
done: DBOS numbers steps in call order, so a run that skipped the nodes before
the checkpoint reaches its next step at the first step's number and DBOS ends
the run with DBOSUnexpectedStepError. It would need step numbering that
tolerates a skipped prefix; with every side effect a step, replaying from
START costs only the nodes' own CPU.

Run id = DBOS workflow id = checkpoint thread_id = run_events run_id, for both
workflows (start_run / run_request_agent); run_cleanup depends on it. Each
workflow drops its checkpoints when it ends.

Everything here is guarded: with durable runs unconfigured (no DATABASE_URL /
DBOS not constructed) the module still imports, but agent_run is a stub and
start_run raises — routes/runs.py surfaces that as 503.
"""
import asyncio
import contextlib
import contextvars
import functools
import logging
import math
import os
import threading
import time
from collections import Counter
from typing import Optional

from dbos._error import DBOSWorkflowCancelledError

import coding_jobs
import durable_runtime
import event_writer
import run_cleanup
import run_events
from encoding_library.observability import count, observe
from graph import allocator, approvals, for_each, messages, parallel
from graph.dynamic_graph import build_durable_graph_for_customer, get_or_build_durable_graph
from graph.graph_loader import get_default_graph_and_nodes, get_graph_and_nodes_by_id
from graph.helper_loader import attach_helpers
from graph.nodes import coding_agent
from graph.other_keys import OtherKeyUsage
from activity.recorder import attach_routes, attach_step_order, routes_of
from graph.ask_user_tool import ASK_USER_TOOL, NO_REPLY
from models import ExecuteAgentGraphRequest, RetrieveRequest
from turn_setup import (
    _FALLBACK_CONFIG,
    _FALLBACK_MEMORY_NODE_ID,
    _FALLBACK_NODE_ID,
    _FALLBACK_NODE_TYPE,
    _build_agent_graph_state,
    _build_node_configs,
    _build_state,
    _enabled_builtin_tools,
    _tools_step_tools,
    _prepare_agent_node_configs,
)
from activity import ActivityRecorder
from activity.schema import TURN_COMPLETED, TURN_ERROR
from ports import durability, partition
from streaming import log_stream_failure, model_is_gone, stream_events_dicts, user_facing_llm_error

logger = logging.getLogger(__name__)

# In-graph HITL (interrupt/resume) config.
_RESUME_TOPIC = "resume"
_WITHDRAWN = "withdrawn_run"
# What the row of a run says of its reply when the run was given up before it had that row: no model was called.
NEVER_RAN = "never_ran"
# In the row of a run whose start had a limit: its caller may have been told that the engine doesn't run it.
_LIMITED = "start_limited"
# How long a start waits for the run's row where the caller runs the turn itself otherwise (the cloud's proxy).
START_WAIT_SEC = float(os.getenv("RUN_START_WAIT_SEC", "10"))
_DATABASE_ASK_SEC = 2.0
_starting: Counter = Counter()  # this process's starts with a limit, by run, until the run begins
_given_up: set[str] = set()  # the runs whose start was over without a row: one that comes later is of no run
_row_missed = False  # the last start had no row in time
# How long a run durably waits on POST /runs/{id}/resume before giving up.
_RESUME_TIMEOUT_SEC = durability.RESUME_TIMEOUT_SEC
# Safety cap on interrupt→resume cycles per run (runaway guard).
_MAX_RESUME_CYCLES = int(os.getenv("RUN_MAX_RESUME_CYCLES", "50"))
# How many recovered runs execute at once. After a crash DBOS hands back every
# run that was in flight in the same instant; run together on a freshly booted
# process they reload all their attachments at once, enough to be OOM-killed
# again before any of them finishes. Runs started normally never wait.
_RECOVERY_CONCURRENCY = max(1, int(os.getenv("RUN_RECOVERY_CONCURRENCY", "2")))
# A queued recovered run publishes this often: the proxy gives up on a run
# whose stream shows no progress for 3 minutes.
_RECOVERY_HEARTBEAT_SEC = 30.0
_RECOVERY_POLL_SEC = 0.5
# In the row of a recovered run: how many engines broke down while it worked, whether it works now (it holds a slot),
# and how many steps it had recorded when it was last recovered.
_CRASHES, _AT_WORK, _STEPS = "crashes", "at_work", "steps"
_working: set[str] = set()  # the recovered runs that hold a slot in this process
# How long a stop of the engine waits until its runs' rows say so.
_STOP_NOTE_SEC = 2.0
_recovery_lock = threading.Lock()
_recovering = 0


async def _drain_replies() -> int:
    """Takes every reply already waiting on the run's resume topic; returns how many."""
    from dbos import DBOS

    drained = 0
    while await DBOS.recv_async(topic=_RESUME_TOPIC, timeout_seconds=0) is not None:
        drained += 1
    return drained


async def _wait_for_coding_job(request: dict) -> dict | None:
    """The runner's reply for a Coding agent step's job (coding_jobs.finish_job or
    fail_job), or None once the step's time limit runs out. Anything else on the
    resume topic, such as a late answer to an earlier question, is dropped."""
    from dbos import DBOS

    deadline = time.monotonic() + min(int(request.get("time_limit_sec") or 0), _RESUME_TIMEOUT_SEC)
    while (remaining := deadline - time.monotonic()) > 0:
        value = await DBOS.recv_async(topic=_RESUME_TOPIC, timeout_seconds=max(1, int(remaining)))
        if value is None:
            return None
        if isinstance(value, dict) and value.get("coding_job") == request.get("job"):
            return value
        logger.info("Dropped a reply that isn't for coding job %s", request.get("job"))
    return None


async def _wait_for_person():
    """What the person sent, or None once the wait's time runs out. A coding job's end is never their answer: it can
    reach a run again that went on since, and it is dropped without starting the wait's time over."""
    from dbos import DBOS

    deadline = time.monotonic() + _RESUME_TIMEOUT_SEC
    remaining = _RESUME_TIMEOUT_SEC
    while remaining > 0:
        value = await DBOS.recv_async(topic=_RESUME_TOPIC, timeout_seconds=remaining)
        if not (isinstance(value, dict) and "coding_job" in value):
            return value
        logger.info("Dropped the end of coding job %s: the run waits for a person", value["coding_job"])
        remaining = math.ceil(deadline - time.monotonic())
    return None


def _unanswered(request):
    """What a run waiting on `request` resumes with when no reply came in
    time: a question the model asked (ask_user) goes on with "no reply" as
    its tool result; an approval goes down Not approved, failing closed;
    anything else (a Human check) ends the run."""
    kind = request.get("type") if isinstance(request, dict) else None
    if kind == ASK_USER_TOOL:
        return NO_REPLY
    if kind in approvals.TYPES:
        return approvals.NO_REPLY_ANSWER
    return None


async def _pending_interrupts(graph, cfg) -> list:
    """Interrupt payloads the graph is currently paused on (empty if none)."""
    try:
        snap = await graph.aget_state(cfg)
    except Exception:
        logger.exception("could not read graph state for interrupt check")
        return []
    ints = list(getattr(snap, "interrupts", None) or [])
    if not ints:
        for t in getattr(snap, "tasks", []) or []:
            ints.extend(getattr(t, "interrupts", None) or [])
    return [getattr(i, "value", i) for i in ints]

# Durable direct-LLM fallback (memory + one generation node), compiled once with
# the checkpointer. Mirrors routes.retrieve._direct_graph for customers with no
# configured agent graph. Keyed by nothing — the checkpointer is a singleton.
_durable_fallback = None


def _durable_direct_graph(checkpointer):
    """Durable variant of the direct-LLM pipeline (memory + generation)."""
    global _durable_fallback
    if _durable_fallback is None:
        from langgraph.graph import END, StateGraph

        from graph.nodes.llm_node import make_llm_node
        from graph.nodes.memory import memory
        from graph.state import RetrievalState

        builder = StateGraph(RetrievalState)
        builder.add_node(_FALLBACK_MEMORY_NODE_ID, memory(_FALLBACK_MEMORY_NODE_ID))
        builder.add_node(_FALLBACK_NODE_ID, make_llm_node(_FALLBACK_NODE_TYPE))
        builder.set_entry_point(_FALLBACK_MEMORY_NODE_ID)
        builder.add_edge(_FALLBACK_MEMORY_NODE_ID, _FALLBACK_NODE_ID)
        builder.add_edge(_FALLBACK_NODE_ID, END)
        _durable_fallback = builder.compile(checkpointer=checkpointer)
    node_type_map = {_FALLBACK_MEMORY_NODE_ID: "MEMORY", _FALLBACK_NODE_ID: _FALLBACK_NODE_TYPE}
    node_name_map = {_FALLBACK_MEMORY_NODE_ID: "Memory", _FALLBACK_NODE_ID: "Response Generator"}
    node_configs = {_FALLBACK_NODE_TYPE: _FALLBACK_CONFIG}
    streaming_nodes = {_FALLBACK_NODE_ID}
    from graph.dynamic_graph import _DEFAULT_MAX_ITERATIONS
    return _durable_fallback, node_type_map, node_name_map, node_configs, streaming_nodes, _DEFAULT_MAX_ITERATIONS


def _resolve_durable_graph(customer_id: str, graph_id, checkpointer, snapshot: dict | None = None):
    """Durable counterpart of routes.retrieve._resolve_graph: same DDB loading
    and ownership check, but compiles the checkpointer-bound variant. A
    draft's [snapshot] is built as it is, uncached: it changes as it's edited."""
    if snapshot:
        graph_record, nodes = snapshot["graph"], snapshot["nodes"]
        graph, max_iterations = build_durable_graph_for_customer(graph_record, nodes, checkpointer)
        node_type_map, node_configs, streaming_nodes = _build_node_configs(
            nodes, customer_id, graph_record.get("customerId"))
        attach_helpers(customer_id, node_type_map, node_configs)
        attach_routes(graph_record, node_configs)
        attach_step_order(graph_record, node_configs)
        node_name_map = {n["nodeId"]: n.get("name") or n["nodeType"] for n in nodes}
        coding_agent.attach_names(graph_record, node_type_map, node_name_map, node_configs)
        return graph, node_type_map, node_name_map, node_configs, streaming_nodes, max_iterations
    if graph_id:
        graph_data = get_graph_and_nodes_by_id(graph_id)
        owner = graph_data[0].get("customerId") if graph_data else None
        if graph_data is None or owner not in (customer_id, "System"):
            raise ValueError(f"Agent '{graph_id}' not found")
    else:
        graph_data = get_default_graph_and_nodes(customer_id)
    if graph_data is None:
        logger.info("No graph for customer=%s — durable direct-LLM fallback", customer_id)
        return _durable_direct_graph(checkpointer)

    graph_record, nodes = graph_data
    cache_key = f"graph#{graph_id}" if graph_id else customer_id
    graph, max_iterations = get_or_build_durable_graph(cache_key, graph_record, nodes, checkpointer)
    node_type_map, node_configs, streaming_nodes = _build_node_configs(nodes, customer_id, graph_record.get("customerId"))
    attach_helpers(customer_id, node_type_map, node_configs)
    # Where each route by value or Route step can go, for the activity log's "Reviewer · approved".
    attach_routes(graph_record, node_configs)
    attach_step_order(graph_record, node_configs)
    node_name_map = {n["nodeId"]: n.get("name") or n["nodeType"] for n in nodes}
    coding_agent.attach_names(graph_record, node_type_map, node_name_map, node_configs)
    return graph, node_type_map, node_name_map, node_configs, streaming_nodes, max_iterations


# Stop signals for the agent runs executing in this process, by run id.
_local_runs: dict[str, asyncio.Event] = {}


@contextlib.asynccontextmanager
async def _recovery_slot(run_id: str, stop: asyncio.Event, alone: bool = False):
    """Hold one of the _RECOVERY_CONCURRENCY slots for a recovered run, or all of them for one that goes `alone`."""
    global _recovering
    slots = _RECOVERY_CONCURRENCY if alone else 1
    queued_at = time.monotonic()
    last_heartbeat = None
    while True:
        with _recovery_lock:
            if _recovering + slots <= _RECOVERY_CONCURRENCY:
                _recovering += slots
                break
        if stop.is_set():
            raise DBOSWorkflowCancelledError(f"Workflow {run_id} is cancelled.")
        now = time.monotonic()
        if last_heartbeat is None or now - last_heartbeat >= _RECOVERY_HEARTBEAT_SEC:
            await run_events.publish(run_id, {"recovery_queued": True})
            last_heartbeat = now
        await asyncio.sleep(_RECOVERY_POLL_SEC)
    observe("agent_run_recovery_wait_duration_seconds", time.monotonic() - queued_at)
    try:
        yield
    finally:
        with _recovery_lock:
            _recovering -= slots


async def _outside(coroutine):
    """What `coroutine` returns, run outside the workflow, whose recorded steps must be the same in every process."""
    return await asyncio.create_task(coroutine, context=contextvars.Context())


@contextlib.asynccontextmanager
async def _recovered_work(run_id: str, stop: asyncio.Event, crashes: int, steps: int):
    """A slot for a recovered run, whose row says for as long as the run holds it that it works: an engine that breaks
    down then counts against it (_crashes). One that an engine broke down under goes alone, so that it takes no other
    recovered run along any more."""
    async with _recovery_slot(run_id, stop, alone=crashes > 0):
        await _outside(_note(run_id, {_CRASHES: crashes, _AT_WORK: True, _STEPS: steps}))
        _working.add(run_id)
        try:
            yield
        finally:
            _working.discard(run_id)
        await _outside(_note(run_id, {_AT_WORK: False}))


async def _crashes(run_id: str) -> tuple[int, int]:
    """How many engines broke down while the recovered run worked, since it last recorded a new step, and how many steps
    it has. A run that waited, for a slot, a person or a coding job, or whose engine was stopped in order, has no part in it."""
    row, steps = await _outside(_attributes(run_id)), await asyncio.to_thread(_steps, run_id)
    if steps > int(row.get(_STEPS) or 0):
        return 0, steps
    return int(row.get(_CRASHES) or 0) + bool(row.get(_AT_WORK)), steps


def _steps(run_id: str) -> int:
    """How many steps DBOS has recorded of a run, whose results stay unread."""
    import sqlalchemy as sa
    from dbos._dbos import _get_dbos_instance
    from dbos._sys_db import db_retry

    db = _get_dbos_instance()._sys_db
    recorded = db.tables.operation_outputs

    @db_retry(sys_db=db)  # a run waits for its database, as everywhere else
    def read() -> int:
        with db.engine.connect() as connection:
            return connection.execute(sa.select(sa.func.count()).where(recorded.c.workflow_uuid == run_id)).scalar_one()

    return read()


async def _give_up(run_id: str) -> None:
    """Ends a run under which too many engines broke down: whoever follows it sees it end as interrupted, and what it
    started ends with it."""
    from dbos import DBOS

    async def end_children() -> None:
        for child in await DBOS.list_workflows_async(parent_workflow_id=run_id, status=["PENDING", "ENQUEUED"],
                                                     load_input=False, load_output=False):
            await DBOS.cancel_workflow_async(child.workflow_id)

    count("agent_run_recovery_given_up_total")
    logger.error("Run %s is not run again: its engine broke down %d times while it was recovered", run_id, durability.RECOVERY_ATTEMPTS)
    for ending in (end_children, functools.partial(coding_jobs.stop_run_jobs, run_id)):
        try:
            await _outside(ending())
        except Exception:
            logger.exception("Run %s: what it started may go on", run_id)
    raise RuntimeError(f"The engine broke down {durability.RECOVERY_ATTEMPTS} times while this run was recovered")


async def engine_stops() -> None:
    """Notes in the rows of the recovered runs that work in this process that it is stopped in order. Called before it
    stops. DBOS writes again and again while its database is away: a daemon thread, which holds up no process's end."""
    working = list(_working)
    if not working:
        return
    loop, noted = asyncio.get_running_loop(), asyncio.Event()

    def write() -> None:
        try:
            for run_id in working:
                _note_now(run_id, {_AT_WORK: False})
        except Exception:
            logger.exception("Runs can't be told that this engine is stopped in order")
        else:
            with contextlib.suppress(RuntimeError):  # the loop is closed
                loop.call_soon_threadsafe(noted.set)

    threading.Thread(target=write, name="engine-stops", daemon=True).start()
    try:
        await asyncio.wait_for(noted.wait(), _STOP_NOTE_SEC)
    except asyncio.TimeoutError:
        logger.warning("%d run(s) may not know that this engine was stopped in order", len(working))


def _note_now(run_id: str, what: dict) -> None:
    from dbos import DBOS

    DBOS.update_workflow_attributes(run_id, what, merge=True)


async def _cancelled(run_id: str, stop: asyncio.Event) -> bool:
    """Stopped in this process, or cancelled through another machine (its stop
    signal can't reach this one, and a cancel doesn't wake a waiting recv)."""
    if stop.is_set():
        return True
    from dbos import DBOS, WorkflowStatusString

    try:
        status = await DBOS.get_workflow_status_async(run_id)
    except Exception:
        logger.warning("agent_run run_id=%s: couldn't read the run's status after an answer", run_id, exc_info=True)
        return False
    return status is not None and status.status == WorkflowStatusString.CANCELLED.value


def signal_cancel(run_id: str) -> bool:
    """Stop a cancelled run that executes in this process at its next event.
    False when it runs elsewhere; DBOS's preemptible LLM step stops it there."""
    stop = _local_runs.get(run_id)
    if stop is None:
        return False
    stop.set()
    return True


async def _run_agent_graph(run_id: str, run_input: dict) -> dict:
    """The workflow body (kept plain so it can be unit-tested without DBOS).
    Streams graph events into run_events and returns a summary."""
    request_start = time.monotonic()
    checkpointer = durable_runtime.get_checkpointer()
    if checkpointer is None:
        raise RuntimeError("durable runs not ready — no checkpointer")

    req = RetrieveRequest.model_validate({**run_input, "stream": True})
    partition.set(req.customer_id)

    logger.info("agent_run START run_id=%s customer=%s graph_id=%s", run_id, req.customer_id, req.graph_id)
    restarted = await run_events.latest_seq(run_id) > 0
    crashes, steps = await _crashes(run_id) if restarted else (0, 0)
    if crashes >= durability.RECOVERY_ATTEMPTS:
        await _give_up(run_id)
    count("agent_run_started_total", source=req.request_source or "conversation")
    run_start = time.perf_counter()

    usage: dict = {}
    error: dict = {}
    stop = _local_runs[run_id] = asyncio.Event()
    try:
        # DBOS recovery reruns this body from the top after a crash, appending
        # to the events the first attempt already published. The marker tells
        # a reattaching consumer to drop what it accumulated; LLM steps that
        # completed replay memoized without streaming tokens, so the answer may
        # then arrive only as the terminal event's generated_response.
        if restarted:
            # LangGraph merges the input into the state a thread holds. Left there, the first
            # attempt's state would start a finished Coding agent step again, send the model
            # each tool exchange twice and take an Approval step for its next round.
            await run_cleanup.delete_checkpoints(run_id)
            await run_events.publish(run_id, {"run_restarted": True})
            count("agent_run_restarted_total", source=req.request_source or "conversation")
        else:
            # Before anything is loaded: a run that a crash cuts off is run again only when it has published
            # (_may_be_given_up). No reader of the events makes anything of this one.
            await run_events.publish(run_id, {"run_began": True})

        def paced():
            return _recovered_work(run_id, stop, crashes, steps) if restarted else contextlib.nullcontext()

        async with event_writer.events_of(run_id) as events:
            async with paced():
                (graph, node_type_map, node_name_map, node_configs, streaming_nodes,
                 max_iterations) = await asyncio.to_thread(
                     _resolve_durable_graph, req.customer_id, req.graph_id, checkpointer, req.graph_snapshot)
                builtin_tools = _enabled_builtin_tools(node_type_map, node_configs)
                state = _build_state(req, node_configs, builtin_tools, _tools_step_tools(node_type_map, node_configs))
            cfg = {"configurable": {"thread_id": run_id}}
            graph_input = state  # dict on a fresh run; Command(resume=...) after an interrupt
            # One activity log for the whole run, across every human-input resume.
            hidden_types, hidden_names = for_each.hidden_steps(node_configs, node_type_map)
            recorder = ActivityRecorder(
                node_type_map={**node_type_map, **hidden_types},
                node_name_map={**node_name_map, **hidden_names},
                streaming_nodes=streaming_nodes,
                structured_output=bool(req.response_schema),
                started_at=request_start,
                branches=parallel.branch_map(node_configs, node_type_map),
                routes=routes_of(node_configs),
                test_run=req.test_run,
                node_configs=node_configs,
            )
            # A For each step that needs more vendors with keys than the account
            # has stops the run here, before any call.
            problem = await asyncio.to_thread(
                for_each.preflight,
                [{"nodeId": i, "nodeType": t, "name": node_name_map.get(i), "config": node_configs.get(i) or {}}
                 for i, t in node_type_map.items()],
                req.customer_id,
            )
            if problem:
                error = {**problem, "error_type": "agent_needs_keys"}
                await events.publish(error)
            resume_cycles = 0
            while not error:
                async with paced(), contextlib.aclosing(stream_events_dicts(
                    graph_input,
                    graph=graph,
                    node_type_map=node_type_map,
                    node_name_map=node_name_map,
                    streaming_nodes=streaming_nodes,
                    recursion_limit=max_iterations,
                    request_start=request_start,
                    structured_output=bool(req.response_schema),
                    builtin_tool_names=set(builtin_tools),
                    thread_id=run_id,
                    recorder=recorder,
                )) as payloads:
                    async for payload in payloads:
                        # The model can be far ahead of the database, so a cancelled
                        # run must stop here rather than drain what it wrote.
                        if stop.is_set():
                            raise DBOSWorkflowCancelledError(f"Workflow {run_id} is cancelled.")
                        await events.publish(payload)
                        if "usage" in payload:
                            usage = payload["usage"]
                        if "error" in payload:
                            error = payload
                    # A Coding agent step's runner writes too, from here on.
                    await events.written()

                if error:
                    break
                # If the graph paused on interrupt() (a HUMAN_INPUT node), surface the
                # request and durably wait for POST /runs/{id}/resume — survives
                # crash/redeploy via DBOS.recv — then resume from the checkpoint.
                pending = await _pending_interrupts(graph, cfg)
                if not pending:
                    break
                resume_cycles += 1
                if resume_cycles > _MAX_RESUME_CYCLES:
                    error = {**messages.payload("RUN_RESUME_LIMIT"), "error_type": "runaway"}
                    break
                _ai = pending[0]
                _ai_payload = {**_ai, "run_id": run_id} if isinstance(_ai, dict) else {"value": _ai, "run_id": run_id}
                from dbos import DBOS
                from langgraph.types import Command

                # A Coding agent step waits on the Mac app's runner, not a person: no
                # reply box, and its step stays open for the runner's events.
                if isinstance(_ai, dict) and _ai.get("type") == coding_agent.INTERRUPT_TYPE:
                    recorder.hold()
                    value = await _wait_for_coding_job(_ai)
                    if value is None:
                        await coding_jobs.stop_job(req.customer_id, _ai.get("job"))
                        value = {"coding_job": _ai.get("job"), "status": "timeout"}
                    graph_input = Command(resume=value)
                    continue

                # A reply sent while nothing waited (a late answer to a question that
                # went unanswered) is dropped before the person is asked again, so it
                # never answers this question.
                stale = await _drain_replies()
                if stale:
                    logger.info("agent_run run_id=%s: dropped %d late repl(ies) before asking again", run_id, stale)
                # Time spent waiting on the human is not counted as the agent's time.
                for activity_event in recorder.pause():
                    await events.publish({"activity": activity_event})
                await events.publish({"awaiting_input": _ai_payload})
                count("agent_run_awaiting_input_total")

                value = await _wait_for_person()
                # A cancel doesn't wake a waiting recv, so an answer sent after Stop
                # still arrives here; it must not resume the run.
                if await _cancelled(run_id, stop):
                    raise DBOSWorkflowCancelledError(f"Workflow {run_id} is cancelled.")
                if value is None:
                    value = _unanswered(_ai)
                if value is None:
                    error = {**messages.payload("RUN_INPUT_TIMEOUT"), "error_type": "resume_timeout"}
                    break
                graph_input = Command(resume=value)
                recorder.resume()

            for activity_event in recorder.finish(TURN_ERROR if error else TURN_COMPLETED):
                await events.publish({"activity": activity_event})

            # Authoritative final state from the checkpoint (post-resume-safe).
            final: dict = {}
            try:
                snap = await graph.aget_state({"configurable": {"thread_id": run_id}})
                final = getattr(snap, "values", None) or {}
            except Exception:
                logger.exception("agent_run run_id=%s: could not read final checkpoint state", run_id)

            summary = {
                "run_id": run_id,
                "customer_id": req.customer_id,
                "generated_response": final.get("generated_response") or (final.get("scratch") or {}).get(coding_agent.CODING_REPLY_KEY),
                "tool_calls": final.get("tool_calls"),
                "generated_artifacts": final.get("generated_artifacts", []),
                "usage": usage or final.get("usage", {}),
                "error": error.get("error") or final.get("error"),
                "error_type": error.get("error_type"),
                **{key: error[key] for key in ("code", "params", "detail") if key in error},
            }
            status = "error" if summary["error"] else "completed"
            await events.publish({"status": status, **summary}, terminal=True)
        count("agent_run_total", status=status, source=req.request_source or "conversation")
        observe("agent_run_duration_seconds", time.perf_counter() - run_start)
        logger.info("agent_run END run_id=%s status=%s tokens=%s", run_id, status, summary["usage"].get("total_tokens"))
        return summary
    except DBOSWorkflowCancelledError:
        # POST /runs/{id}/cancel: the preemptible LLM step was aborted mid-call,
        # or the next step refused to start. Nothing more is published, because
        # the cancel route already dropped this run's event channel.
        count("agent_run_total", status="cancelled", source=req.request_source or "conversation")
        observe("agent_run_duration_seconds", time.perf_counter() - run_start)
        logger.info("agent_run CANCELLED run_id=%s", run_id)
        raise
    finally:
        _local_runs.pop(run_id, None)
        parallel.release(run_id)
        allocator.release_soon()


async def _request_agent_run(run_id: str, run_input: dict) -> dict:
    """
    Durable request-agent execution (titles, personas, memory extraction — see
    routes.retrieve.execute_agent_graph, which dispatches here on durable=true).
    Kept plain so it can be unit-tested without DBOS.

    Unlike agent_run there is no event stream and no interrupt handling: a
    request agent is a short internal generation whose caller awaits the
    result. Durability means the LLM calls inside run as exactly-once DBOS
    steps (credentials resolved from DynamoDB — never checkpointed), and a
    crash/redeploy re-invokes the workflow, which runs the graph again from
    START with every completed call replaying its recorded result instead of
    re-billing (see the module docstring).
    """
    checkpointer = durable_runtime.get_checkpointer()
    if checkpointer is None:
        raise RuntimeError("durable runs not ready — no checkpointer")

    req = ExecuteAgentGraphRequest.model_validate(run_input)
    partition.set(req.customer_id)

    graph_data = await asyncio.to_thread(get_graph_and_nodes_by_id, req.graph_id)
    if graph_data is None:
        raise ValueError(f"graph {req.graph_id} not found")
    graph_record, nodes = graph_data
    graph, max_iterations = get_or_build_durable_graph(
        f"graph#{req.graph_id}", graph_record, nodes, checkpointer
    )
    node_configs, response_prompt = await asyncio.to_thread(
        _prepare_agent_node_configs, nodes, req.variables, req.customer_id, graph_record.get("customerId"))
    state = _build_agent_graph_state(req, node_configs, response_prompt)

    logger.info(
        "request_agent_run START run_id=%s customer=%s graph_id=%s source=%s",
        run_id, req.customer_id, req.graph_id, req.request_source,
    )
    run_start = time.perf_counter()
    on_other_keys = OtherKeyUsage()
    try:
        result = await graph.ainvoke(
            state,
            config={"recursion_limit": max_iterations, "configurable": {"thread_id": run_id}, "callbacks": [on_other_keys]},
        )
        summary = {
            "generated_response": result.get("generated_response"),
            "error": result.get("error"),
            "usage": on_other_keys.add_to(result.get("usage", {})),
        }
    except Exception as e:
        # The workflow ends with the error as data, like agent_run. Raised, DBOS
        # would pickle the exception into workflow_status.error, and a vendor
        # SDK's exception carries the request it sent, API key included.
        kind, payload = user_facing_llm_error(e, req.llm_provider)
        log_stream_failure(e, kind, f"request_agent_run run_id={run_id}")
        summary = {
            "generated_response": None,
            "error": payload["error"],
            "error_type": kind,
            **{key: payload[key] for key in ("code", "params", "detail") if key in payload},
            "model_gone": model_is_gone(e, req.llm_model),
            "usage": on_other_keys.add_to({}),
        }
    status = "error" if summary["error"] else "completed"
    count("request_agent_run_total", status=status, source=req.request_source or "internal")
    observe("request_agent_run_duration_seconds", time.perf_counter() - run_start)
    logger.info("request_agent_run END run_id=%s status=%s", run_id, status)
    return summary


# --- DBOS binding (only when durable runs are configured) --------------------
if durable_runtime.dbos_constructed():
    from dbos import DBOS

    # Registers subagent_run (spawn_agent's child workflow) before launch, so
    # recovery can resume a child that a crash/redeploy interrupted.
    import graph.subagent  # noqa: F401

    @DBOS.workflow(name="agent_run")
    async def agent_run(run_id: str, run_input: dict) -> dict:
        started_here = _starting.pop(run_id, 0) > 0
        if given_up(run_id) or not started_here and await _may_be_given_up(run_id):
            await note_reply(run_id, NEVER_RAN)
            return {}
        async with run_cleanup.checkpoints_dropped_at_end(run_id):
            return await _run_agent_graph(run_id, run_input)

    @DBOS.workflow(name="request_agent_run", max_recovery_attempts=durability.RESTARTS)
    async def request_agent_run(run_id: str, run_input: dict) -> dict:
        async with run_cleanup.checkpoints_dropped_at_end(run_id):
            return await _request_agent_run(run_id, run_input)

    @DBOS.workflow(name=_WITHDRAWN)
    async def withdrawn_run() -> None:
        """Nothing: it only has the id (withdraw)."""
else:
    async def agent_run(run_id: str, run_input: dict) -> dict:  # type: ignore[misc]
        raise RuntimeError("durable runs not configured (DATABASE_URL unset)")

    async def request_agent_run(run_id: str, run_input: dict) -> dict:  # type: ignore[misc]
        raise RuntimeError("durable runs not configured (DATABASE_URL unset)")


class RunIdTaken(Exception):
    """A run has this id already, whose row says `record` of its reply, or it was `withdrawn`: nothing was started."""

    def __init__(self, run_id: str, withdrawn: bool, record: Optional[dict] = None):
        super().__init__(f"Run id {run_id} is {'withdrawn' if withdrawn else 'taken'}")
        self.withdrawn, self.record = withdrawn, record or {}


class StartGivenUp(Exception):
    """The run has no row yet, and calls no model if it gets one: the caller may run the turn itself."""


async def can_start(writes_first: bool = False) -> bool:
    """Whether a run would get its row now. The database is asked after a start that got none in time, so that while
    it is away no turn waits, and always for a caller that `writes_first`, so that a turn it is away for leaves nothing."""
    global _row_missed
    if writes_first or _row_missed:
        _row_missed = not await durable_runtime.answers(_DATABASE_ASK_SEC if _row_missed else START_WAIT_SEC)
    return not _row_missed


async def start_run(run_id: str, run_input: dict, reply: Optional[dict] = None, *, within: Optional[float] = None):
    """Start a run in the background under workflow-id=run_id. Its row, which DBOS
    writes before the run begins, is the record of who has the turn: of all who
    start or withdraw an id one gets it, the others raise RunIdTaken. `reply` names
    the reply that this engine saves of the run (Turn.record), by ids only; without
    one the caller saves it. Started directly, not through a DBOS queue: a queue
    costs a worker polling Postgres every second and up to a poll interval of start
    latency. Returns the DBOS handle.

    DBOS writes the row again and again while its database is away. `within` seconds later the start raises
    StartGivenUp, and a row that comes after that ends without a model call, in this process or, after a restart,
    in another (_may_be_given_up)."""
    global _row_missed
    if not durable_runtime.is_ready():
        raise RuntimeError("durable runs not ready")
    if given_up(run_id):
        raise StartGivenUp(run_id)
    if within is None:
        return await _claim(run_id, reply, agent_run, run_id, run_input)
    begun = asyncio.create_task(_claim_limited(run_id, reply, run_input), name=f"start-{run_id}")
    if not (await asyncio.wait({begun}, timeout=within))[0]:
        _given_up.add(run_id)
        _row_missed = True
        begun.add_done_callback(functools.partial(_started_late, run_id))
        count("agent_run_start_given_up_total")
        logger.error("Run %s has no row after %s s: it is given up", run_id, within)
        raise StartGivenUp(run_id)
    return begun.result()


async def _claim_limited(run_id: str, reply: Optional[dict], run_input: dict):
    _starting[run_id] += 1
    try:
        return await _claim(run_id, {**(reply or {}), _LIMITED: True}, agent_run, run_id, run_input)
    except RunIdTaken:  # after any other failure the row may be there, and its run begin
        if _starting[run_id] > 0:
            _starting[run_id] -= 1
        raise


def _started_late(run_id: str, begun: asyncio.Task) -> None:
    if begun.cancelled() or begun.exception() is not None:  # it gets no row any more
        _given_up.discard(run_id)


def given_up(run_id: str) -> bool:
    """Whether this process answered that it doesn't run `run_id`, whatever its row says by now."""
    return run_id in _given_up


async def _may_be_given_up(run_id: str) -> bool:
    """For a run that another process started: whether that may have answered that it doesn't run it. It published
    nothing, as a run does before anything else, and only that process knew what it had answered."""
    if await run_events.latest_seq(run_id):
        return False
    return bool((await _outside(record_of(run_id))).get(_LIMITED))


async def withdraw(run_id: str) -> Optional[dict]:
    """After this no run starts under `run_id` any more: None. Or one has: what its row
    says of its reply, {} when the engine doesn't save that."""
    if not durable_runtime.is_ready():
        raise RuntimeError("durable runs not ready")
    try:
        if not given_up(run_id):
            await _claim(run_id, None, withdrawn_run)
        return None
    except RunIdTaken as e:
        return None if e.withdrawn else e.record


async def take(name: str) -> bool:
    """Whether the caller is the one who gets `name`, which is given once."""
    try:
        await _claim(name, None, withdrawn_run)
        return True
    except RunIdTaken:
        return False


async def taken_at(name: str) -> float:
    """When `name` was given (take), in seconds since 1970; now when that isn't known any more."""
    from dbos import DBOS

    found = await DBOS.list_workflows_async(workflow_ids=[name], load_input=False, load_output=False)
    return found[0].created_at / 1000 if found else time.time()


async def record_of(run_id: str) -> dict:
    """What the run's row says of its reply; {} when the engine doesn't save it, or has no such run."""
    return await _attributes(run_id) if durable_runtime.is_ready() else {}


async def require_free(run_id: str) -> None:
    """Raises RunIdTaken when `run_id` has a row. One that is free now may be taken by the time of start_run."""
    from dbos import DBOS

    if durable_runtime.is_ready() and await DBOS.list_workflows_async(workflow_ids=[run_id], load_input=False, load_output=False):
        raise RunIdTaken(run_id, False)


async def _attributes(run_id: str) -> dict:
    from dbos import DBOS

    found = await DBOS.list_workflows_async(workflow_ids=[run_id], load_input=False, load_output=False)
    return (found[0].attributes if found else None) or {}


async def note_reply(run_id: str, reply: str) -> None:
    """Notes in the run's row what became of its reply."""
    await _note(run_id, {"reply": reply})


async def _note(run_id: str, what: dict) -> None:
    from dbos import DBOS

    await DBOS.update_workflow_attributes_async(run_id, what, merge=True)


async def _claim(run_id: str, reply: Optional[dict], workflow, *args):
    from dbos import DBOS, SetWorkflowAttributes, SetWorkflowID, error

    try:
        with SetWorkflowID(run_id, workflow_id_reuse_policy="reject"), SetWorkflowAttributes(reply):
            return await DBOS.start_workflow_async(workflow, *args)
    except error.DBOSWorkflowIDInUseError as e:
        record = {} if e.workflow_name == _WITHDRAWN else await record_of(run_id)
        raise RunIdTaken(run_id, e.workflow_name == _WITHDRAWN or record.get("reply") == NEVER_RAN, record) from None


async def run_request_agent(run_id: str, run_input: dict) -> dict:
    """Run a request agent to completion under workflow-id=run_id."""
    from dbos import SetWorkflowID

    with SetWorkflowID(run_id):
        return await request_agent_run(run_id, run_input)
