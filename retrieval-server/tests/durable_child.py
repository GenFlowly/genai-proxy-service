"""
A durable run in its own process, on DBOS over SQLite, for the tests that
SIGKILL it (tests/test_durable_recovery.py). Not a test module.

    python tests/durable_child.py <sqlite file> <release|-> <mode> <log file>

The run is a LangGraph graph like agent_run's: a Tools step whose calls go
through the real TOOL_EXECUTOR, then a park step. Every side effect appends a
line to the log, so the parent can count how often each one happened.

Modes:
  start       start run "run-1", park on DBOS.recv once the tools have run
  start-slow  start run "run-1" whose second tool call hangs mid-call
  recover     launch; DBOS (and adoption, with a release) recovers the run;
              send the reply a parked run waits for; print the run's status
"""
import asyncio
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

DB, RELEASE, MODE, LOG = sys.argv[1:5]
os.environ["DATABASE_URL"] = f"sqlite:///{DB}"
if RELEASE != "-":
    os.environ["ENGINE_RELEASE"] = RELEASE
os.environ.setdefault("DBOS_INTERNAL_QUEUE_POLL_SEC", "0.2")
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

import hosts.cloud  # noqa: E402,F401  puts the engine and cloud roots on sys.path
import durable_runtime  # noqa: E402  constructs DBOS on the SQLite file
from dbos import DBOS, SetWorkflowID  # noqa: E402
from langgraph.graph import END, StateGraph  # noqa: E402

import graph.nodes.tool_executor as tool_executor_module  # noqa: E402
from graph.state import RetrievalState  # noqa: E402
from graph_tools.base import GraphTool, ToolResult  # noqa: E402

RUN_ID = "run-1"


def note(line: str) -> None:
    with open(LOG, "a") as f:
        f.write(line + "\n")
        f.flush()
        os.fsync(f.fileno())


class _SideEffect(GraphTool):
    """Stands in for web_search credits, a PDF written, a connector call."""

    def __init__(self, name, hangs=False):
        self.name = name
        self.description = name
        self.parameters = {"type": "object", "properties": {}}
        self.credential_ref = None
        self._hangs = hangs

    async def run(self, args, context):
        note(f"{self.name}:start")
        if self._hangs and MODE == "start-slow":
            await asyncio.sleep(3600)
        note(f"{self.name}:done")
        return ToolResult(content=f"{self.name} ok")


TOOLS = [_SideEffect("charge"), _SideEffect("write_file", hangs=True)]
tool_executor_module.tools_for = lambda names, customer_id=None: [t for t in TOOLS if t.name in names]


async def park(state):
    note("park")
    if MODE in ("start", "start-slow"):
        await DBOS.recv_async(topic="resume", timeout_seconds=3600)
    else:
        await DBOS.recv_async(topic="resume", timeout_seconds=30)
    note("finished")
    return {"generated_response": "done"}


def _graph():
    builder = StateGraph(RetrievalState)
    builder.add_node("TOOLS", tool_executor_module.tool_executor("TOOLS"))
    builder.add_node("PARK", park)
    builder.set_entry_point("TOOLS")
    builder.add_edge("TOOLS", "PARK")
    builder.add_edge("PARK", END)
    return builder.compile()


@DBOS.workflow(name="agent_run")
async def agent_run(run_id: str, run_input: dict) -> dict:
    note("workflow")
    out = await _graph().ainvoke(run_input)
    return {"generated_response": out.get("generated_response")}


RUN_INPUT = {
    "customer_id": "cust-1",
    "builtin_tools": ["charge", "write_file"],
    "tool_calls": [{"id": "1", "name": "charge", "args": {}}, {"id": "2", "name": "write_file", "args": {}}],
    "generated_response": "",
}


async def main():
    DBOS.launch()
    if durable_runtime.ENGINE_RELEASE:
        durable_runtime.adopt_earlier_releases(durable_runtime.ENGINE_RELEASE, durable_runtime._own_executor_ids())
    if MODE in ("start", "start-slow"):
        with SetWorkflowID(RUN_ID):
            await DBOS.start_workflow_async(agent_run, RUN_ID, RUN_INPUT)
        await asyncio.sleep(3600)
        return
    for _ in range(150):
        status = await DBOS.get_workflow_status_async(RUN_ID)
        if status is not None and status.status == "PENDING":
            await DBOS.send_async(RUN_ID, "go", topic="resume")
        if status is not None and status.status in ("SUCCESS", "ERROR"):
            break
        await asyncio.sleep(0.1)
    print(f"STATUS {status.status if status else None} {status.app_version if status else None}", flush=True)
    DBOS.destroy()


asyncio.run(main())
