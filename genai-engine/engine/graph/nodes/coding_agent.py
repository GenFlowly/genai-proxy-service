import hashlib
import logging
from typing import Optional

from langchain_core.runnables import RunnableConfig
from langgraph.types import interrupt

from graph import messages
from graph.agent_names import AGENT_NAME_KEY
from graph.nodes.llm_node import _render_template, _route_output, _trace_entry
from graph.state import RetrievalState

logger = logging.getLogger(__name__)

INTERRUPT_TYPE = "coding_agent"
DEFAULT_OUTPUT_KEY = "coding_result"
DEFAULT_TIME_LIMIT_MINUTES = 30
MAX_TIME_LIMIT_MINUTES = 60
MAX_FILES_IN_ACTIVITY = 50
RESPONSE_EXCERPT_CHARS = 1500
# Run-time key on a Coding agent step's config: its own name, for the Mac app's dialogs.
STEP_NAME_KEY = "_step_name"
# The steps that call tools, whose Mac-run servers the person allows in the agent's name.
_TOOL_STEPS = frozenset({"TOOL_EXECUTOR", "FOR_EACH", "LOOP"})
# The last Coding agent step's whole answer: the run's reply when no step wrote generated_response,
# as a Code agent's turn is answered by its coding agent.
CODING_REPLY_KEY = "coding_reply"

# Codes the Mac app's runner fails a job with; any other becomes CODING_AGENT_FAILED.
RUNNER_CODES = frozenset({
    "CODING_AGENT_CLI_MISSING", "CODING_AGENT_CLI_SIGNED_OUT", "CODING_AGENT_NOT_APPROVED",
    "CODING_AGENT_APPROVAL_NEEDED", "CODING_AGENT_PROMPT_TOO_LONG", "CODING_AGENT_WORKSPACE_MISSING", "CODING_AGENT_WORKSPACE_REFUSED", "CODING_AGENT_DISCONNECTED", "CODING_AGENT_FAILED",
    "CODING_AGENT_MODEL_UNKNOWN", "CODING_AGENT_UNSUPPORTED_VERSION", "CODING_AGENT_STOPPED",
    "CODING_AGENT_APPROVAL_TOOL_BLOCKED",
})


class CodingAgentError(messages.CodedMessage, RuntimeError):
    """The step can't run, or its coding agent failed: the run fails with this message."""


def time_limit_minutes(config: dict) -> int:
    try:
        minutes = int(config.get("time_limit_minutes") or DEFAULT_TIME_LIMIT_MINUTES)
    except (TypeError, ValueError):
        minutes = DEFAULT_TIME_LIMIT_MINUTES
    return max(1, min(MAX_TIME_LIMIT_MINUTES, minutes))


def job_id_for(run_id: str, node_id: str, run_number: int) -> str:
    """The same id every time the step's nth run executes, so a resumed (or replayed)
    step finds the job it created instead of creating another."""
    digest = hashlib.sha256(f"{run_id}|{node_id}|{run_number}".encode()).hexdigest()
    return f"job_{digest[:32]}"


def attach_names(graph_record: dict, node_type_map: dict, node_name_map: dict, node_configs: dict) -> None:
    """Puts the agent's name on the run config of each step that can ask something of the
    Mac, and a Coding agent step's own beside it, so its dialogs can say who asks."""
    agent_name = (graph_record or {}).get("name")
    for node, node_type in node_type_map.items():
        if node_type == "CODING_AGENT":
            node_configs[node] = {**(node_configs.get(node) or {}), STEP_NAME_KEY: node_name_map.get(node), AGENT_NAME_KEY: agent_name}
        elif node_type in _TOOL_STEPS and agent_name:
            node_configs[node] = {**(node_configs.get(node) or {}), AGENT_NAME_KEY: agent_name}


def coding_agent(node_id: Optional[str] = None):
    """
    The Coding agent step (durable /runs path only). A coding CLI (Claude Code,
    Codex or OpenCode) on the Mac app that started the run does the work in a
    local folder; the run waits for it.

    The node renders its Prompt, checks the run's Mac app is online, creates a
    job for it (coding_jobs) and interrupts. runs.agent_run waits on the job
    without asking anyone (no awaiting_input) and keeps the step open while the
    runner's events stream into it. The runner's result resumes the run: the
    final answer is the step's Response. A failure, the time limit or Stop
    fails the step with its message.

    Config (CustomerGraphNodes.config): agent, model, input_template,
    workspace, max_level, time_limit_minutes, output_key (default coding_result).
    """
    async def node(state: RetrievalState, config: RunnableConfig) -> dict:
        import coding_jobs  # the host's coding binding (ports/coding.py)

        step_config = (state.get("node_configs") or {}).get(node_id) or {}
        customer_id = state["customer_id"]
        run_id = ((config or {}).get("configurable") or {}).get("thread_id")
        runs = dict(state.get("coding_runs") or {})
        run_number = int(runs.get(node_id, 0)) + 1
        minutes = time_limit_minutes(step_config)
        prompt = _render_template(step_config.get("input_template") or "", state)

        job_id = job_id_for(run_id, node_id, run_number) if run_id else None
        job = await coding_jobs.get_job(customer_id, job_id) if job_id else None
        if job is None:
            runner_id = state.get("runner_id")
            if not job_id or not runner_id or not await coding_jobs.is_online(customer_id, runner_id):
                raise CodingAgentError("CODING_AGENT_NO_RUNNER")
            settings = {
                "agent": step_config.get("agent"),
                "model": step_config.get("model") or None,
                "workspace": step_config.get("workspace"),
                "maxLevel": step_config.get("max_level") or None,
                "timeLimitMinutes": minutes,
                "outputKey": step_config.get("output_key") or DEFAULT_OUTPUT_KEY,
                "activityStepId": f"{node_id}:{run_number}",
                "stepName": step_config.get(STEP_NAME_KEY),
                "agentName": step_config.get(AGENT_NAME_KEY),
            }
            preference = coding_jobs.capped_preference(state.get("coding_preference"), step_config.get("max_level"))
            turn_id = state.get("turn_id")
            try:
                await coding_jobs.create_job(customer_id, run_id, node_id, runner_id, settings, prompt,
                                             preferences=preference, job_id=job_id,
                                             turn_key=f"{turn_id}|{node_id}|{run_number}" if turn_id else None,
                                             instructions=state.get("coding_instruction"))
            except coding_jobs.TurnTaken:
                raise CodingAgentError("CODING_AGENT_ONE_MODEL")
            logger.info("Node CODING_AGENT (%s): job %s for runner %s (level %s from %s)",
                        node_id, job_id, runner_id, preference["level"], preference["source"])

        reply = interrupt({"type": INTERRUPT_TYPE, "node": node_id, "job": job_id, "time_limit_sec": minutes * 60})
        return _result(node_id, step_config, prompt, reply, minutes, {**runs, node_id: run_number})

    node.__name__ = f"coding_agent_{(node_id or 'default').lower()}"
    return node


def _result(node_id: str, step_config: dict, prompt: str, reply, minutes: int, runs: dict) -> dict:
    import coding_jobs

    reply = reply if isinstance(reply, dict) else {}
    status = reply.get("status")
    # The step's end names its job, so the panel can open the job's audit record.
    job = {"job": reply["coding_job"]} if isinstance(reply.get("coding_job"), str) else {}
    if status == "timeout":
        raise CodingAgentError("CODING_AGENT_TIME_LIMIT", minutes=minutes, **job)
    if status != coding_jobs.FINISHED:
        code = reply.get("code") if reply.get("code") in RUNNER_CODES else "CODING_AGENT_FAILED"
        params = {k: v for k, v in (reply.get("params") or {}).items() if isinstance(k, str)}
        raise CodingAgentError(code, **{**params, **job})

    result = reply.get("result") if isinstance(reply.get("result"), dict) else {}
    answer = result.get("finalAnswer") if isinstance(result.get("finalAnswer"), str) else ""
    files = [f for f in result.get("filesChanged") or [] if isinstance(f, dict)]
    logger.info("Node CODING_AGENT (%s): finished, %d file(s) changed", node_id, len(files))
    summary = {
        **job,
        "agent": step_config.get("agent"),
        "exit_status": result.get("exitStatus"),
        "files_changed": files[:MAX_FILES_IN_ACTIVITY],
        "usage": result.get("usage") if isinstance(result.get("usage"), dict) else None,
        "diff_truncated": bool(result.get("diffTruncated")),
        "response": answer[:RESPONSE_EXCERPT_CHARS],
    }
    if len(files) > MAX_FILES_IN_ACTIVITY:
        summary["files_changed_count"] = len(files)
    if len(answer) > RESPONSE_EXCERPT_CHARS:
        summary["response_chars"] = len(answer)
    output = _route_output(step_config.get("output_key") or DEFAULT_OUTPUT_KEY, answer)
    scratch = {**output.pop("scratch", {}), "coding": {k: v for k, v in summary.items() if v is not None},
               CODING_REPLY_KEY: answer}
    return {**output, **_trace_entry("CODING_AGENT", prompt, answer), "coding_runs": runs, "scratch": scratch}
