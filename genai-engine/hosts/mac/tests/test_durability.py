"""DBOS and LangGraph on the one SQLite file, through the real sidecar: the
spike's scenarios a-g (UA-596).

  a  a run parks on a Human check; its clock stops while it waits
  b  an answer resumes it, from the API or from another process
  c  SIGKILL in the middle of an LLM step: recovered, marked restarted, the
     finished steps not called again
  d  SIGKILL while parked, then an answer; and an answer sent while the
     sidecar is down is kept
  e  Stop while a subagent runs: the child workflow is cancelled with it; a
     crash while the child runs recovers both
  f  retention: ended runs, their events and checkpoints are swept, the file
     vacuumed, a parked run kept
  g  ten runs at once: no lock errors, every run's events in order
"""
import json
import threading
import time
import unittest

import httpx

from hosts.mac.tests.harness import IDENTITY, FakeHost, Script, Sidecar, cleanup, frames_of, short_dir

PARK_GRAPH = "GRpark"
SPAWN_GRAPH = "GRspawn"


def _graphs() -> list[dict]:
    park_nodes = [
        {"nodeId": "slow", "nodeType": "GENERATION", "name": "Draft", "config": json.dumps(
            {"input_template": "SLOW {original_query}", "output_key": "draft", "include_conversation_history": False})},
        {"nodeId": "ask", "nodeType": "HUMAN_INPUT", "name": "Check", "config": json.dumps(
            {"prompt": "Approve the draft?"})},
        {"nodeId": "final", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": json.dumps(
            {"input_template": "FINAL {draft} / {human_response}", "output_key": "generated_response",
             "is_streaming": True, "include_conversation_history": False})},
    ]
    spawn_nodes = [
        {"nodeId": "generator", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": json.dumps(
            {"input_template": "{original_query}", "output_key": "generated_response", "is_streaming": True,
             "include_conversation_history": False, "tools": ["spawn_agent"]})},
        {"nodeId": "tools", "nodeType": "TOOL_EXECUTOR", "name": "Tools", "config": json.dumps(
            {"tools": ["spawn_agent"], "subagents": []})},
    ]
    return [
        {"graphId": PARK_GRAPH, "customerId": "local", "name": "Park", "isDefault": False, "entryPoint": "slow",
         "maxIterations": 10, "nodes": park_nodes, "edges": json.dumps({"edges": [
             {"from": "slow", "to": "ask"}, {"from": "ask", "to": "final"}, {"from": "final", "to": "__end__"}]})},
        {"graphId": SPAWN_GRAPH, "customerId": "local", "name": "Spawn", "isDefault": False,
         "entryPoint": "generator", "maxIterations": 10, "nodes": spawn_nodes, "edges": json.dumps({
             "edges": [{"from": "tools", "to": "generator"}],
             "conditional_edges": [{"from": "generator", "condition_type": "tool_route",
                                    "routes": {"builtin": "tools", "caller": "__end__", "none": "__end__"}}]})},
    ]


def _seed(sidecar: Sidecar, account: str = "local") -> None:
    import sqlite3

    conn = sqlite3.connect(f"{sidecar.data_dir}/engine.sqlite", timeout=30)
    for graph in _graphs():
        conn.execute("INSERT OR REPLACE INTO items (account_id, tbl, pk, body) VALUES (?, 'CustomerGraphs', ?, ?)",
                     (account, graph["graphId"], json.dumps({**graph, "customerId": account})))
    conn.commit()
    conn.close()


# Seconds the model holds an answer that must not arrive before the test ends the call.
HELD = 600.0


class _Durable(unittest.TestCase):
    env: dict = {}

    def setUp(self):
        self.base = short_dir("eng")
        self.sidecar = Sidecar(self.base, env=self.env)
        self.script = Script()
        self.host = FakeHost(self.sidecar.host_socket, self.sidecar.token, self.script).start()
        self.sidecar.start()
        _seed(self.sidecar)

    def tearDown(self):
        self.sidecar.stop()
        self.host.stop()
        cleanup(self.base)

    def turn(self, prompt: str, graph: str = PARK_GRAPH, generation_id: str | None = None,
             identity: str = IDENTITY) -> str:
        """Starts a turn and returns its run id, leaving the stream."""
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "prompt": {"prompt": prompt},
                "conversationId": "", "client": "mac", "agentId": graph, "generationId": generation_id}
        with self.sidecar.client(timeout=30) as c:
            with c.stream("POST", "/api/v1/generate-text-stream", json=body,
                          headers={"X-Identity": identity}) as response:
                self.assertEqual(response.status_code, 200, self.sidecar.logs()[-4000:] if response.status_code >= 500 else None)
                for line in response.iter_lines():
                    if line.strip():
                        frame = json.loads(line)
                        if frame["t"] == "run":
                            return frame["v"]
        raise AssertionError("no run frame")

    def events(self, run_id: str) -> list[dict]:
        conn = self.sidecar.db()
        try:
            return [{"seq": r[0], "event": json.loads(r[1]), "terminal": bool(r[2])} for r in conn.execute(
                "SELECT seq, event, terminal FROM run_events WHERE run_id = ? ORDER BY seq", (run_id,))]
        finally:
            conn.close()

    def wait_event(self, run_id: str, test, timeout: float = 60.0, after_seq: int = 0) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            for row in self.events(run_id):
                if row["seq"] > after_seq and test(row):
                    return row
            time.sleep(0.1)
        # A run that never gets there is only diagnosable from the sidecar's side: its DBOS status and its log
        # (UA-658: on CI the runner's log is gone with the test's folder).
        raise AssertionError(f"{run_id}: not seen in {[r['event'] for r in self.events(run_id)]}; "
                             f"workflow status {self.status(run_id)}; sidecar alive: {self.sidecar.proc.poll() is None}\n"
                             f"{self.sidecar.logs()[-6000:]}")

    def parked(self, run_id: str, timeout: float = 60.0, after_seq: int = 0) -> dict:
        return self.wait_event(run_id, lambda r: "awaiting_input" in r["event"], timeout, after_seq)

    def done(self, run_id: str, timeout: float = 60.0) -> dict:
        return self.wait_event(run_id, lambda r: r["terminal"], timeout)

    def status(self, run_id: str):
        conn = self.sidecar.db()
        try:
            row = conn.execute("SELECT status, recovery_attempts FROM workflow_status WHERE workflow_uuid = ?",
                               (run_id,)).fetchone()
            return (row[0], row[1]) if row else None
        finally:
            conn.close()

    def wait_status(self, run_id: str, status: str, timeout: float = 15.0) -> None:
        """DBOS records the workflow's end just after its terminal event."""
        deadline = time.time() + timeout
        while time.time() < deadline and (self.status(run_id) or (None,))[0] != status:
            time.sleep(0.1)
        self.assertEqual((self.status(run_id) or (None,))[0], status)

    def resume(self, run_id: str, reply: str = "yes", identity: str = IDENTITY) -> None:
        response = self.sidecar.post(f"/api/v1/runs/{run_id}/resume", json={"reply": reply},
                                     headers={"X-Identity": identity})
        self.assertEqual(response.json(), {"resumed": True})

    def calls(self, label: str) -> int:
        return sum(1 for c in self.script.calls if c["prompt"].startswith(label))

    def assert_in_order(self, run_id: str) -> list[dict]:
        rows = self.events(run_id)
        self.assertEqual([r["seq"] for r in rows], list(range(1, len(rows) + 1)))
        self.assertTrue(rows[-1]["terminal"])
        self.assertEqual(sum(r["terminal"] for r in rows), 1)
        return rows

    def clock(self, run_id: str) -> int | None:
        with self.sidecar.client(timeout=10) as c:
            with c.stream("GET", f"/api/v1/runs/{run_id}/stream", headers={"X-Identity": IDENTITY}) as response:
                for line in response.iter_lines():
                    if line.strip():
                        return json.loads(line).get("ms")
        return None

    def no_lock_errors(self) -> None:
        bad = [line for line in self.sidecar.logs().splitlines() if "database is locked" in line.lower()]
        self.assertEqual(bad, [])


class ParkAndResumeTest(_Durable):
    def test_a_a_parked_run_waits_with_its_clock_stopped(self):
        self.script.answers["FINAL"] = "Approved and done."
        run = self.turn("draft a plan")
        ask = self.parked(run)
        self.assertEqual(ask["event"]["awaiting_input"]["run_id"], run)
        self.assertEqual(self.status(run)[0], "PENDING")
        first = self.clock(run)
        time.sleep(1.2)
        self.assertEqual(self.clock(run), first)
        self.assertEqual(self.sidecar.get("/engine/health").json()["pendingRuns"], 1)
        self.resume(run, "approved")
        end = self.done(run)
        self.assertEqual(end["event"]["status"], "completed")
        self.assertEqual(end["event"]["generated_response"], "Approved and done.")
        self.wait_status(run, "SUCCESS")
        self.assert_in_order(run)
        self.assertEqual((self.calls("SLOW"), self.calls("FINAL")), (1, 1))
        self.assertIn("approved", next(c["prompt"] for c in self.script.calls if "FINAL" in c["prompt"]))

    def test_b_an_answer_from_another_process_resumes_the_run(self):
        from dbos import DBOSClient

        run = self.turn("draft a plan")
        self.parked(run)
        client = DBOSClient(system_database_url=f"sqlite:///{self.sidecar.data_dir}/engine.sqlite")
        try:
            client.send(run, {"reply": "from elsewhere"}, topic="resume")
        finally:
            client.destroy()
        self.assertEqual(self.done(run)["event"]["status"], "completed")
        self.assertIn("from elsewhere", next(c["prompt"] for c in self.script.calls if "FINAL" in c["prompt"]))


class CrashTest(_Durable):
    def test_c_sigkill_mid_step_recovers_and_finished_steps_are_not_called_again(self):
        self.script.fail_first["SLOW"] = 1
        self.script.hold["SLOW"] = HELD
        run = self.turn("crash me mid-step")
        deadline = time.time() + 30
        while self.calls("SLOW") < 2 and time.time() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.calls("SLOW"), 2)
        self.sidecar.kill9()
        self.script.hold["SLOW"] = 0.5
        self.sidecar.start()
        self.parked(run, timeout=60)
        self.assertEqual(self.calls("SLOW"), 3)
        self.resume(run)
        self.assertEqual(self.done(run)["event"]["status"], "completed")
        rows = self.assert_in_order(run)
        self.assertEqual(sum(1 for r in rows if "run_restarted" in r["event"]), 1)
        self.assertEqual((self.calls("SLOW"), self.calls("FINAL")), (3, 1))
        self.no_lock_errors()

    def test_d_sigkill_while_parked_then_an_answer(self):
        run = self.turn("park then crash")
        first = self.parked(run)
        self.sidecar.kill9()
        self.sidecar.start()
        self.parked(run, after_seq=first["seq"])
        self.assertEqual(self.status(run)[0], "PENDING")
        self.assertEqual(self.calls("SLOW"), 1)
        self.resume(run, "after the crash")
        self.assertEqual(self.done(run)["event"]["status"], "completed")
        rows = self.assert_in_order(run)
        self.assertEqual(sum(1 for r in rows if "run_restarted" in r["event"]), 1)
        self.assertEqual((self.calls("SLOW"), self.calls("FINAL")), (1, 1))

    def test_d_a_run_that_waits_or_is_quit_is_run_again_however_often(self):
        self.script.hold["SLOW"] = HELD
        run = self.turn("quit again and again")
        for calls in range(1, 6):
            deadline = time.time() + 60
            while self.calls("SLOW") < calls and time.time() < deadline:
                time.sleep(0.05)
            self.assertEqual(self.calls("SLOW"), calls, self.sidecar.logs()[-4000:])
            self.sidecar.stop()
            if calls == 5:
                self.script.hold["SLOW"] = 0
            self.sidecar.start()
        seq = self.parked(run)["seq"]
        for _ in range(5):
            self.sidecar.kill9()
            self.sidecar.start()
            seq = self.parked(run, after_seq=seq)["seq"]
        self.resume(run)
        self.assertEqual(self.done(run)["event"]["status"], "completed")
        self.assert_in_order(run)

    def test_d_an_answer_sent_while_the_sidecar_is_down_is_kept(self):
        from dbos import DBOSClient

        run = self.turn("park then go down")
        self.parked(run)
        self.sidecar.kill9()
        client = DBOSClient(system_database_url=f"sqlite:///{self.sidecar.data_dir}/engine.sqlite")
        try:
            client.send(run, {"reply": "sent while down"}, topic="resume")
        finally:
            client.destroy()
        self.sidecar.start()
        end = self.done(run)
        self.assertEqual(end["event"]["status"], "completed")
        self.assertIn("sent while down", next(c["prompt"] for c in self.script.calls if "FINAL" in c["prompt"]))


class PartitionTest(_Durable):
    def test_a_run_calls_out_for_its_own_account_after_a_switch_and_a_crash(self):
        cust_a = json.dumps({"mode": "signedIn", "partition": "cust-A", "user": {"id": "a"}})
        cust_b = json.dumps({"mode": "signedIn", "partition": "cust-B", "user": {"id": "b"}})
        _seed(self.sidecar, "cust-A")
        run = self.turn("draft for A", identity=cust_a)
        self.parked(run)
        self.sidecar.kill9()
        self.sidecar.start()
        self.parked(run, after_seq=self.parked(run)["seq"])
        refused = self.sidecar.post(f"/api/v1/runs/{run}/resume", json={"reply": "B"}, headers={"X-Identity": cust_b})
        self.assertEqual(refused.status_code, 404)
        self.resume(run, "from A", identity=cust_a)
        self.assertEqual(self.done(run)["event"]["status"], "completed")
        self.assertEqual({c["partition"] for c in self.script.calls}, {"cust-A"})


class AwakeTest(_Durable):
    def wait_awake(self, expected: list, timeout: float = 20.0) -> None:
        deadline = time.time() + timeout
        while time.time() < deadline and self.script.run_active != expected:
            time.sleep(0.05)
        self.assertEqual(self.script.run_active, expected)

    def test_the_app_keeps_the_mac_awake_only_while_a_run_works(self):
        cust = json.dumps({"mode": "signedIn", "partition": "cust-A", "user": {"id": "a"}})
        _seed(self.sidecar, "cust-A")
        self.script.hold["SLOW"] = 1.0
        first = self.turn("first", identity=cust)
        self.wait_awake([(True, "cust-A")])
        second = self.turn("second", identity=cust)
        self.parked(first)
        self.parked(second)
        self.wait_awake([(True, "cust-A"), (False, "cust-A")])
        self.resume(first, identity=cust)
        self.done(first)
        self.wait_awake([(True, "cust-A"), (False, "cust-A"), (True, "cust-A"), (False, "cust-A")])
        self.resume(second, identity=cust)
        self.done(second)
        self.wait_awake([(True, "cust-A"), (False, "cust-A")] * 3)

    def test_a_failing_call_does_not_fail_the_run(self):
        self.script.run_active_fails = True
        self.script.answers["FINAL"] = "fine"
        run = self.turn("the app can't be told")
        self.parked(run)
        self.resume(run)
        self.assertEqual(self.done(run)["event"]["status"], "completed")
        self.assertEqual([active for active, _ in self.script.run_active][:2], [True, False])


class ChildWorkflowTest(_Durable):
    def _spawning(self, hold: float):
        self.script.tool_calls["SPAWN"] = [{"id": "call_1", "type": "function", "function": {
            "name": "spawn_agent", "arguments": json.dumps({"purpose": "Check the child", "prompt": "CHILD task"})}}]
        self.script.answers["SPAWN"] = "The parent's answer."
        self.script.answers["CHILD"] = "The child's report."
        self.script.hold["CHILD"] = hold

    def _children(self, run_id: str) -> list[tuple]:
        conn = self.sidecar.db()
        try:
            return conn.execute("SELECT workflow_uuid, status FROM workflow_status WHERE parent_workflow_id = ?",
                                (run_id,)).fetchall()
        finally:
            conn.close()

    def test_e_stop_cancels_the_running_child(self):
        self._spawning(HELD)
        run = self.turn("SPAWN a child", graph=SPAWN_GRAPH, generation_id="gen-e")
        deadline = time.time() + 30
        while not self.calls("CHILD") and time.time() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.calls("CHILD"), 1)
        response = self.sidecar.post("/api/v1/generations/cancel", params={"responseMessageId": "gen-e"})
        self.assertEqual(response.json(), {"cancelled": True})
        deadline = time.time() + 15
        while time.time() < deadline and not (self._children(run) and all(
                s == "CANCELLED" for _, s in self._children(run)) and self.status(run)[0] == "CANCELLED"):
            time.sleep(0.1)
        self.assertEqual(self.status(run)[0], "CANCELLED")
        self.assertTrue(self._children(run))
        self.assertTrue(all(status == "CANCELLED" for _, status in self._children(run)), self._children(run))
        self.assertEqual(self.calls("CHILD"), 1)

    def test_e_a_crash_while_the_child_runs_recovers_both(self):
        self._spawning(HELD)
        run = self.turn("SPAWN a child", graph=SPAWN_GRAPH)
        deadline = time.time() + 30
        while not self.calls("CHILD") and time.time() < deadline:
            time.sleep(0.05)
        self.sidecar.kill9()
        self.script.hold["CHILD"] = 0.2
        self.sidecar.start()
        end = self.done(run, timeout=90)
        self.assertEqual(end["event"]["status"], "completed")
        self.assertEqual(end["event"]["generated_response"], "The parent's answer.")
        self.assertEqual(self.calls("CHILD"), 2)
        self.assertTrue(all(status == "SUCCESS" for _, status in self._children(run)), self._children(run))


class RetentionTest(_Durable):
    env = {"RUN_RETENTION_SEC": "3600", "RUN_CLEANUP_INTERVAL_SEC": "3600", "ENGINE_VACUUM_INTERVAL_SEC": "0"}

    def test_f_ended_runs_are_swept_the_file_vacuumed_and_a_parked_run_kept(self):
        self.script.answers["FINAL"] = "done"
        ended = []
        for i in range(5):
            run = self.turn(f"run {i}")
            self.parked(run)
            self.resume(run)
            self.done(run)
            ended.append(run)
        parked = self.turn("stay parked")
        asked = self.parked(parked)
        for r in ended:
            self.wait_status(r, "SUCCESS")
        self.sidecar.stop()
        self.sidecar.env["RUN_RETENTION_SEC"] = "0"
        self.sidecar.start()
        self.parked(parked, after_seq=asked["seq"])
        deadline = time.time() + 20
        while time.time() < deadline and any(self.status(r) for r in ended):
            time.sleep(0.2)
        self.assertEqual([self.status(r) for r in ended], [None] * 5)
        conn = self.sidecar.db()
        try:
            for table, column in (("run_events", "run_id"), ("checkpoints", "thread_id"), ("writes", "thread_id")):
                marks = ",".join("?" * len(ended))
                left = conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {column} IN ({marks})", ended).fetchone()[0]
                self.assertEqual(left, 0, table)
            deadline = time.time() + 10
            while time.time() < deadline and not conn.execute(
                    "SELECT value FROM engine_meta WHERE key = 'last_vacuum_at'").fetchone():
                time.sleep(0.2)
            self.assertTrue(conn.execute("SELECT value FROM engine_meta WHERE key = 'last_vacuum_at'").fetchone())
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        finally:
            conn.close()
        self.assertEqual(self.status(parked)[0], "PENDING")
        self.assertTrue(self.events(parked))
        self.resume(parked)
        self.assertEqual(self.done(parked)["event"]["status"], "completed")


class EngineUpdateTest(_Durable):
    def _set_version(self, run_id: str, version: str) -> None:
        import sqlite3

        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        conn.execute("UPDATE workflow_status SET application_version = ? WHERE workflow_uuid = ?", (version, run_id))
        conn.commit()
        conn.close()

    def test_a_run_parked_by_an_earlier_engine_of_the_same_format_is_adopted(self):
        from ports.durability import RUNS_FORMAT

        self.script.answers["FINAL"] = "adopted"
        run = self.turn("park under an old engine")
        self.parked(run)
        self.sidecar.stop()
        self._set_version(run, f"0.0.1+runs{RUNS_FORMAT}")
        self.sidecar.start()
        self.assertEqual(self.sidecar.get("/engine/health").json()["pendingRuns"], 1)
        self.resume(run, "after the update")
        end = self.done(run)
        self.assertEqual(end["event"]["status"], "completed")
        self.assertEqual(end["event"]["generated_response"], "adopted")

    def test_a_run_of_another_format_ends_with_an_error_the_app_can_show(self):
        run = self.turn("park under an incompatible engine")
        self.parked(run)
        self.sidecar.stop()
        self._set_version(run, "0.0.1")
        self.sidecar.start()
        end = self.done(run)
        self.assertEqual(end["event"]["status"], "error")
        self.assertEqual(end["event"]["error_type"], "engine_updated")
        self.assertEqual(self.status(run)[0], "CANCELLED")
        refused = self.sidecar.post(f"/api/v1/runs/{run}/resume", json={"reply": "late"})
        self.assertEqual(refused.status_code, 404)
        self.assertEqual(self.sidecar.get("/engine/health").json()["pendingRuns"], 0)


class RestartKeepsTheReplyTest(_Durable):
    def test_a_reply_is_stored_when_its_run_finishes_after_a_sigkill(self):
        self.script.answers["FINAL"] = "Stored after the crash."
        run = self.turn("park then crash then answer")
        first = self.parked(run)
        self.sidecar.kill9()
        self.sidecar.start()
        self.parked(run, after_seq=first["seq"])
        self.resume(run)
        self.done(run)
        conn = self.sidecar.db()
        try:
            reply_id = conn.execute("SELECT response_message_id FROM runs WHERE run_id = ?", (run,)).fetchone()[0]
            deadline = time.time() + 20
            body = {}
            while time.time() < deadline:
                row = conn.execute("SELECT body FROM items WHERE tbl = 'Message' AND pk = ?", (reply_id,)).fetchone()
                body = json.loads(row[0]) if row else {}
                if body.get("role") == "assistant":
                    break
                time.sleep(0.2)
        finally:
            conn.close()
        self.assertEqual(body.get("role"), "assistant")
        self.assertEqual(body["text"], "Stored after the crash.")


class ConcurrencyTest(_Durable):
    def test_g_ten_runs_at_once(self):
        self.script.hold["SLOW"] = 1.0
        self.script.answers["FINAL"] = "ok"
        runs = []
        threads = [threading.Thread(target=lambda i=i: runs.append(self.turn(f"concurrent {i}"))) for i in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        self.assertEqual(len(runs), 10)
        for run in runs:
            self.parked(run, timeout=90)
        for run in runs:
            self.resume(run)
        for run in runs:
            self.assertEqual(self.done(run, timeout=90)["event"]["status"], "completed")
            self.assert_in_order(run)
        self.no_lock_errors()


if __name__ == "__main__":
    unittest.main()


class SleepTest(_Durable):
    def test_a_run_the_mac_slept_through_says_so_once_in_its_stream_and_still_finishes(self):
        """UA-617: the wake launch (`wokeFromSleep`) notes the pause on every run still going."""
        self.script.hold["SLOW"] = HELD
        run = self.turn("sleep through me")
        deadline = time.time() + 30
        while self.calls("SLOW") < 1 and time.time() < deadline:
            time.sleep(0.05)
        self.sidecar.kill9()
        self.script.hold["SLOW"] = 0.5
        self.sidecar.spawn(self.sidecar.launch_line(wokeFromSleep=True))
        self.sidecar.wait_ready()
        parked = self.parked(run, timeout=60)
        notices = [r["event"]["activity"] for r in self.events(run)
                   if r["event"].get("activity", {}).get("node") == "__run__"]
        self.assertEqual([(n["type"], n["name_code"], n["summary_code"]) for n in notices],
                         [("step.start", "RUN_PAUSED_FOR_SLEEP", "RUN_RESUMED_AFTER_SLEEP"),
                          ("step.end", "RUN_PAUSED_FOR_SLEEP", "RUN_RESUMED_AFTER_SLEEP")])
        self.assertEqual((notices[1]["kind"], notices[1]["outcome"], notices[1]["name"], notices[1]["summary"]),
                         ("llm", "output", "Paused while this Mac slept", "Picking up where it left off."))
        self.assertLess(notices[1]["at"], 10 ** 7)
        self.assertTrue(all(r["seq"] < parked["seq"] for r in self.events(run)
                            if r["event"].get("activity", {}).get("node") == "__run__"))
        with self.sidecar.client(timeout=10) as c:
            with c.stream("GET", f"/api/v1/runs/{run}/stream", headers={"X-Identity": IDENTITY}) as response:
                frames = []
                for line in response.iter_lines():
                    if line.strip():
                        frames.append(json.loads(line))
                    if any(f["t"] == "ai" for f in frames):
                        break
        self.assertEqual([f["v"]["name_code"] for f in frames if f["t"] == "ac" and f["v"].get("node") == "__run__"],
                         ["RUN_PAUSED_FOR_SLEEP", "RUN_PAUSED_FOR_SLEEP"])
        self.sidecar.kill9()
        self.sidecar.start()
        self.assertEqual(sum(1 for r in self.events(run) if r["event"].get("activity", {}).get("node") == "__run__"), 2)
        self.resume(run)
        self.assertEqual(self.done(run)["event"]["status"], "completed")
        self.no_lock_errors()
