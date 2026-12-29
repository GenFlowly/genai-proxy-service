"""The runs an earlier engine left in its data folder, kept as fixtures/engine_<version>/
(engine.sql and blobs/) and gone on with by the current engine in test_earlier_engine.py.

A published engine's folder is written with that engine's own code, a fake model and
a killed sidecar:

    git archive <its commit> genai-engine | tar -x -C <empty folder>
    python -m hosts.mac.tests.earlier_engine <that folder>/genai-engine

0.1.1 is commit 2a8744810; it asked the app for the Mac-run servers, which this file's fake
app answered as of commit 9b859b3ef and no longer does (load adds the row they come from).

Each run is found by its generation id, which is its kind below. Every kind but
`finished` is still going when the sidecar is killed.
"""
import json
import shutil
import sqlite3
import sys
import time
from pathlib import Path

from hosts.mac.tests import test_attachments, test_durability
from hosts.mac.tests.harness import FILES_TOOLS, IDENTITY, FakeHost, Script, Sidecar, add_files_server, cleanup, short_dir

FIXTURES = Path(__file__).parent / "fixtures"
# Rebuilt by the engine from the items: the search index.
DERIVED = ("search_", "vec_")
# An engine opens a run's newest checkpoint only; the ones before it would triple the file.
NEWEST = {table: "(thread_id, checkpoint_ns, checkpoint_id) IN (SELECT thread_id, checkpoint_ns, MAX(checkpoint_id)"
                 " FROM checkpoints GROUP BY thread_id, checkpoint_ns)" for table in ("checkpoints", "writes")}


def _call(call_id: str, name: str, **args) -> dict:
    return {"id": call_id, "type": "function",
            "function": {"name": name, "arguments": json.dumps({"purpose": "Do it", **args})}}


def _node(node_id: str, node_type: str, name: str, **config) -> dict:
    return {"nodeId": node_id, "nodeType": node_type, "name": name, "config": json.dumps(config)}


def _llm(node_id: str, name: str, template: str, **config) -> dict:
    return _node(node_id, "RESPONSE_GENERATOR", name, **{
        "input_template": template, "output_key": "generated_response", "is_streaming": True,
        "include_conversation_history": False, **config})


def _graph(graph_id: str, nodes: list[dict], edges: list[tuple[str, str]], conditional: list[dict] | None = None) -> dict:
    return {"graphId": graph_id, "customerId": "local", "name": graph_id[2:].title(), "isDefault": False,
            "entryPoint": nodes[0]["nodeId"], "maxIterations": 10, "nodes": nodes,
            "edges": json.dumps({"edges": [{"from": a, "to": b} for a, b in edges], "conditional_edges": conditional or []})}


def graphs() -> list[dict]:
    tools = ["files_read_file", "web_search", "ask_user"]
    return [
        *test_durability._graphs(),
        _graph("GRtools", [_llm("agent", "Answer", "{original_query}", tools=tools),
                           _node("tools", "TOOL_EXECUTOR", "Tools", tools=tools, subagents=[])],
               [("tools", "agent")], [{"from": "agent", "condition_type": "tool_route",
                                       "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]),
        _graph("GRapproval", [_llm("draft", "Draft", "EMAIL {original_query}", output_key="draft", is_streaming=False),
                              _node("gate", "APPROVAL", "Gate", show="draft", question="Send it?", send_back="draft",
                                    max_rounds=3),
                              _llm("final", "Answer", "SENT {approved}")],
               [("draft", "gate"), ("final", "__end__")],
               [{"from": "gate", "condition_type": "approval",
                 "routes": {"approved": "final", "changes": "draft", "not_approved": "__end__"}}]),
        _graph("GRcheck", [_node("code", "CODING_AGENT", "Code", agent="claude-code", input_template="{original_query}",
                                 workspace="/tmp/ws", max_level="edit", time_limit_minutes=60),
                           _node("ask", "HUMAN_INPUT", "Check", prompt="Keep it?"),
                           _llm("final", "Answer", "KEPT {coding_result} / {human_response}")],
               [("code", "ask"), ("ask", "final"), ("final", "__end__")]),
    ]


def script() -> Script:
    s = Script()
    s.default_keys = {("llm", "openai"), ("search", "tavily")}
    s.tool_calls.update({
        "READ": [_call("call_1", "files_read_file", path="README.md")],
        "LOOK": [[_call("call_s", "web_search", query="Porto weather"), _call("call_f", "files_read_file", path="NOTES.md")],
                 [_call("call_q", "ask_user", question="Which day?")]],
        "SPAWN": [_call("call_c", "spawn_agent", prompt="CHILD task")]})
    s.answers.update({"Name": "Blue.", "SLOW": "A slow draft.", "FINAL": "Finished well.", "READ": "It says hello.",
                      "LOOK": "Mild on Monday.", "EMAIL": "Dear Ada", "SENT": "The email is sent.",
                      "SPAWN": "The parent's answer.", "CHILD": "The child's report."})
    return s


# kind -> (prompt, agent, the answer its question gets, the reply it then ends with)
WAITING = {
    "question": ("draft a plan", test_durability.PARK_GRAPH, {"reply": "approved"}, "Finished well."),
    "tool-approval": ("READ the readme", "GRtools", {"request_id": "call_1", "decision": "approve"}, "It says hello."),
    "tool-results": ("LOOK at both files", "GRtools", {"request_id": "call_q", "reply": "Monday"}, "Mild on Monday."),
    "approval-round-2": ("write to Ada", "GRapproval", {"request_id": "gate:2", "decision": "approve"}, "The email is sent."),
}
CUT_OFF = {
    "cut-off-step": ("cut me off mid-step", test_durability.PARK_GRAPH, {"reply": "yes"}, "Finished well."),
    "cut-off-child": ("SPAWN a child", test_durability.SPAWN_GRAPH, None, "The parent's answer."),
}
CODING_APPROVAL = "coding-approval"
PAST_CODING = "past-coding-step"
FINISHED = "finished"


class Folder:
    """A sidecar on the folder, its fake host, and the runs in it by their kind."""

    def __init__(self, root: Path | None = None):
        self.base = short_dir("ear")
        self.sidecar = Sidecar(self.base, **({"root": root} if root else {}))
        self.script = script()
        self.host = FakeHost(self.sidecar.host_socket, self.sidecar.token, self.script).start()

    def close(self) -> None:
        self.sidecar.stop()
        self.host.stop()
        cleanup(self.base)

    def rows(self, sql: str, *args) -> list[dict]:
        conn = self.sidecar.db()
        try:
            return [dict(row) for row in conn.execute(sql, args)]
        finally:
            conn.close()

    def run_id(self, kind: str) -> str:
        return self.rows("SELECT run_id FROM runs WHERE generation_id = ?", kind)[0]["run_id"]

    def events(self, kind: str) -> list[dict]:
        return [{**row, "event": json.loads(row["event"])} for row in self.rows(
            "SELECT seq, event, terminal FROM run_events WHERE run_id = ? ORDER BY seq", self.run_id(kind))]

    def wait(self, kind: str, test, after: int = 0, timeout: float = 90.0) -> dict | None:
        """The run's first event past `after` that `test` takes, or None."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            for row in self.events(kind):
                if row["seq"] > after and test(row):
                    return row
            time.sleep(0.1)
        return None

    def asked(self, kind: str, after: int = 0) -> dict | None:
        """The request the run waits on, or its end."""
        return self.wait(kind, lambda row: "awaiting_input" in row["event"] or row["terminal"], after)

    def resume(self, kind: str, answer: dict) -> dict:
        return self.sidecar.post(f"/api/v1/runs/{self.run_id(kind)}/resume", json=answer).json()

    def turn(self, kind: str, prompt: str, agent: str | None, attachments: list[dict] | None = None, **extra) -> None:
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "mac",
                "agentId": agent, "generationId": kind, "prompt": {"prompt": prompt, "attachments": attachments or []}, **extra}
        with self.sidecar.client(timeout=60) as c:
            with c.stream("POST", "/api/v1/generate-text-stream", json=body, headers={"X-Identity": IDENTITY}) as response:
                if response.status_code != 200:
                    raise AssertionError(f"{kind}: {response.status_code} {response.read()[:500]}")
                next(line for line in response.iter_lines() if line.strip() and json.loads(line)["t"] == "run")

    def calls(self, prefix: str) -> list[dict]:
        return [c for c in self.script.calls if c["prompt"].strip().startswith(prefix)]


def _write(folder: Folder) -> None:
    def ask(kind: str, answers: tuple[dict, ...] = ()) -> None:
        asked = folder.asked(kind)
        for answer in answers:
            assert folder.resume(kind, answer) == {"resumed": True}, kind
            asked = folder.asked(kind, after=asked["seq"])
        assert asked and "awaiting_input" in asked["event"], (kind, asked, folder.sidecar.logs()[-3000:])

    conn = sqlite3.connect(f"{folder.sidecar.data_dir}/engine.sqlite", timeout=30)
    for graph in graphs():
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)",
                     (graph["graphId"], json.dumps(graph)))
    conn.commit()
    conn.close()
    add_files_server(folder.sidecar)

    folder.turn(FINISHED, "Name a colour", None)
    assert folder.wait(FINISHED, lambda row: row["terminal"])
    attached = [_upload(folder, "photo.png", "image/png", test_attachments.png()),
                _upload(folder, "plan.pdf", "application/pdf", test_attachments.pdf())]
    for kind, (prompt, agent, _, _) in WAITING.items():
        folder.turn(kind, prompt, agent, attached if kind == "tool-results" else None)
    ask("question")
    ask("tool-approval")
    ask("tool-results", ({"request_id": "call_f", "decision": "approve"},))
    ask("approval-round-2", ({"request_id": "gate:1", "decision": "changes", "note": "Warmer"},))
    folder.script.coding["default"] = [("finish", {"result": {"finalAnswer": "Added hello().", "exitStatus": 0}}, 0.2)]
    folder.turn(PAST_CODING, "Add a greeting, then ask", "GRcheck")
    ask(PAST_CODING)
    folder.script.coding["default"] = [
        ("question", {"type": "coding_question", "request_id": "toolu_1", "tool": "Bash", "input": {"command": "npm test"},
                      "prompt": "claude-code wants to use Bash", "options": [{"label": "Allow"}, {"label": "Deny"}]}, 0.2),
        ("finish", {"result": {}}, "answer")]
    folder.turn(CODING_APPROVAL, "Add a greeting", "bundled:claude-code", space="build", workspace="/tmp/ws")
    ask(CODING_APPROVAL)
    folder.script.hold.update({"SLOW": 900.0, "CHILD": 900.0})
    calls = {prefix: len(folder.calls(prefix)) for prefix in ("SLOW", "CHILD")}
    for kind, (prompt, agent, _, _) in CUT_OFF.items():
        folder.turn(kind, prompt, agent)
    deadline = time.time() + 60
    while time.time() < deadline and any(len(folder.calls(prefix)) == n for prefix, n in calls.items()):
        time.sleep(0.1)
    time.sleep(2.0)


def _upload(folder: Folder, name: str, media_type: str, data: bytes) -> dict:
    made = folder.sidecar.post("/api/v1/attachments", json={"fileName": name, "mediaType": media_type, "sizeBytes": len(data)}).json()
    with folder.sidecar.client() as c:
        c.put(made["uploadUrl"], content=data, headers={"X-Identity": IDENTITY, "Content-Type": made["mediaType"]}).raise_for_status()
    return {"attachmentId": made["attachmentId"], "s3Key": made["s3Key"], "mediaType": made["mediaType"], "filename": name}


def _dump(data_dir: str) -> str:
    """The file as SQL, without what no engine reads from it."""
    conn = sqlite3.connect(f"{data_dir}/engine.sqlite")
    objects = [(kind, table, sql) for kind, table, sql in conn.execute(
        "SELECT type, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type = 'table' DESC, name")
        if not table.startswith((*DERIVED, "sqlite_"))]
    lines = ["PRAGMA foreign_keys=OFF;", "BEGIN TRANSACTION;", *(f"{sql};" for _, _, sql in objects)]
    for table in (table for kind, table, _ in objects if kind == "table"):
        columns = [row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')]
        values = " || ',' || ".join(f'quote("{column}")' for column in columns)
        lines += [f'INSERT INTO "{table}" VALUES({row[0]});' for row in conn.execute(
            f'SELECT {values} FROM "{table}" WHERE {NEWEST.get(table, "TRUE")} ORDER BY rowid')]
    conn.close()
    return "\n".join([*lines, "COMMIT;", ""])


def load(version: str, data_dir: str) -> None:
    """A copy of the fixture as the sidecar's data folder."""
    source = FIXTURES / f"engine_{version}"
    shutil.copytree(source / "blobs", Path(data_dir) / "blobs")
    conn = sqlite3.connect(f"{data_dir}/engine.sqlite")
    conn.executescript((source / "engine.sql").read_text())
    if not conn.execute("SELECT 1 FROM items WHERE tbl = 'CustomerLocalMcpServers'").fetchone():
        conn.execute("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerLocalMcpServers', 'files', ?)",
                     (json.dumps({"serverId": "files", "name": "files", "command": "npx", "tools": FILES_TOOLS}),))
        conn.commit()
    conn.close()


def main(root: str) -> None:
    folder = Folder(Path(root).resolve())
    out = FIXTURES / f"engine_{folder.sidecar.version}"
    try:
        folder.sidecar.start()
        _write(folder)
        folder.sidecar.kill9()
        out.mkdir()
        (out / "engine.sql").write_text(_dump(folder.sidecar.data_dir))
        shutil.copytree(Path(folder.sidecar.data_dir) / "blobs", out / "blobs")
    finally:
        folder.close()
    print(out)


if __name__ == "__main__":
    main(sys.argv[1])
