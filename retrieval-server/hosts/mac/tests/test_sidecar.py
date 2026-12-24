"""The sidecar as Electron runs it: the launch line, the token on every
request, health and version, and a Chat turn against a fake gateway (UA-596,
UA-599)."""
import json
import os
import stat
import subprocess
import sys
import unittest

import httpx

from hosts.mac import auth
from hosts.mac.tests.harness import (
    IDENTITY, MODELS_DIR, ROOT, FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn,
)


class SidecarTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("eng")
        cls.sidecar = Sidecar(cls.base, models_dir=MODELS_DIR)
        cls.script = Script()
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, cls.script).start()
        cls.health = cls.sidecar.start()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def test_health_and_version(self):
        self.assertEqual(self.health["version"], self.sidecar.version)
        self.assertTrue(self.health["ready"])
        self.assertEqual(self.health["pendingRuns"], 0)
        from graph import embedder

        have_granite = bool(MODELS_DIR) and os.path.exists(os.path.join(embedder.granite_dir(MODELS_DIR), "manifest.json"))
        for _ in range(50):
            if self.sidecar.get("/engine/health").json()["modelLoaded"] == have_granite:
                break
            import time
            time.sleep(0.1)
        self.assertEqual(self.sidecar.get("/engine/health").json()["modelLoaded"], have_granite)
        self.assertEqual(self.sidecar.get("/engine/version").json(), {"version": self.sidecar.version})

    def test_the_socket_and_the_file_are_private(self):
        self.assertEqual(stat.S_IMODE(os.stat(self.sidecar.api_socket).st_mode), 0o600)
        db = os.path.join(self.sidecar.data_dir, "engine.sqlite")
        self.assertEqual(stat.S_IMODE(os.stat(db).st_mode), 0o600)
        conn = self.sidecar.db()
        self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        self.assertTrue({"run_events", "runs", "items", "coding_jobs", "checkpoints", "writes",
                         "workflow_status"} <= tables, tables)

    def test_a_request_without_the_token_is_refused_and_closed(self):
        with httpx.Client(transport=httpx.HTTPTransport(uds=self.sidecar.api_socket), base_url="http://engine") as c:
            response = c.get("/engine/health")
            self.assertEqual(response.status_code, 401)
            self.assertEqual(response.headers.get("connection"), "close")
            nonce = "ab" * 16
            forged = c.get("/engine/health", headers={"X-Engine-Nonce": nonce,
                                                      "X-Engine-Auth": auth.mac(b"x" * 32, "GET", "/engine/health", nonce)})
            self.assertEqual(forged.status_code, 401)

    def test_a_replayed_nonce_is_refused(self):
        nonce = os.urandom(16).hex()
        headers = {"X-Engine-Nonce": nonce,
                   "X-Engine-Auth": auth.mac(self.sidecar.token, "GET", "/engine/health", nonce)}
        with httpx.Client(transport=httpx.HTTPTransport(uds=self.sidecar.api_socket), base_url="http://engine") as c:
            self.assertEqual(c.get("/engine/health", headers=headers).status_code, 200)
            self.assertEqual(c.get("/engine/health", headers=headers).status_code, 401)

    def test_an_api_request_needs_an_identity(self):
        with self.sidecar.client() as c:
            response = c.post("/api/v1/generate-text-stream", json={})
        self.assertEqual(response.status_code, 400)

    def test_a_chat_turn_streams_the_proxys_frames_and_stores_the_reply(self):
        self.script.answers["What is the capital of Portugal"] = "Lisbon is the capital."
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"},
                "prompt": {"instructionId": "", "instructionVersion": "", "prompt": "What is the capital of Portugal?"},
                "selectedResponseId": "", "conversationId": "", "client": "mac", "generationId": "gen-1"}
        response, frames = stream_turn(self.sidecar, body)
        self.assertEqual(response.status_code, 200, frames)
        self.assertEqual(response.headers["x-ai-vendor"], "OPENAI")
        conversation = response.headers["x-conversation-id"]
        reply_id = response.headers["x-response-message-id"]
        self.assertTrue(response.headers["x-message-id"])
        kinds = [f["t"] for f in frames]
        self.assertEqual(kinds[0], "run")
        self.assertEqual(kinds[-1], "done")
        self.assertEqual(frames[-1]["status"], "ok")
        self.assertIn("ac", kinds)
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "Lisbon is the capital.")
        seqs = [f["s"] for f in frames if "s" in f and f["t"] != "run"]
        self.assertEqual(seqs, sorted(seqs))
        self.assertEqual(self.script.calls[-1]["auth"], "Bearer gateway")

        conn = self.sidecar.db()
        for _ in range(50):
            row = conn.execute("SELECT body FROM items WHERE tbl = 'Message' AND pk = ?", (reply_id,)).fetchone()
            if row and json.loads(row[0]).get("role") == "assistant":
                break
            import time
            time.sleep(0.1)
        reply = json.loads(row[0])
        self.assertEqual(reply["text"], "Lisbon is the capital.")
        self.assertEqual(reply["conversationId"], conversation)
        self.assertEqual(reply["previousMessageId"], response.headers["x-message-id"])
        self.assertEqual(reply["aiConfig"], [{"aiVendor": "OPENAI", "model": "gpt-test"}])
        events = conn.execute("SELECT account_id, terminal FROM run_events ORDER BY seq").fetchall()
        self.assertTrue(events and all(r[0] == "local" for r in events))

        self.script.answers["And of Spain"] = "Madrid."
        follow = {**body, "conversationId": conversation, "prompt": {**body["prompt"], "prompt": "And of Spain?"}}
        response, frames = stream_turn(self.sidecar, follow)
        self.assertEqual(response.headers["x-conversation-id"], conversation)
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "Madrid.")

    def test_a_claude_turn_goes_through_the_gateway(self):
        self.script.answers["Say hi"] = "Hi from Claude."
        body = {"aiConfig": {"aiVendor": "CLAUDE", "model": "claude-test"}, "prompt": {"prompt": "Say hi"},
                "conversationId": "", "client": "mac"}
        response, frames = stream_turn(self.sidecar, body)
        self.assertEqual(frames[-1]["status"], "ok", frames)
        self.assertEqual("".join(f["v"] for f in frames if f["t"] == "c"), "Hi from Claude.")
        call = next(c for c in reversed(self.script.calls) if c.get("vendor") == "anthropic")
        self.assertIn(call["auth"], ("gateway", "Bearer gateway"))

    def test_an_unknown_conversation_is_refused_as_the_proxy_refuses_it(self):
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"},
                "prompt": {"prompt": "hi"}, "conversationId": "nope", "client": "mac"}
        response = self.sidecar.post("/api/v1/generate-text-stream", json=body)
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json()["code"], "CONVERSATION_WRITE_FORBIDDEN")


class LaunchTest(unittest.TestCase):
    def _run(self, line: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-m", "hosts.mac"], cwd=str(ROOT), input=line.encode(),
                              capture_output=True, timeout=60)

    def test_a_different_engine_version_is_refused(self):
        base = short_dir("eng")
        try:
            sidecar = Sidecar(base)
            out = self._run(sidecar.launch_line(engineVersion="0.0.0-other"))
            self.assertEqual(out.returncode, 65, out.stderr)
            self.assertFalse(os.path.exists(sidecar.api_socket))
        finally:
            cleanup(base)

    def test_a_bad_launch_line_is_refused(self):
        self.assertEqual(self._run("not json\n").returncode, 64)
        self.assertEqual(self._run(json.dumps({"token": "x"}) + "\n").returncode, 64)

    def test_a_second_engine_on_the_same_data_folder_is_refused(self):
        base = short_dir("eng")
        script = Script()
        first = Sidecar(base)
        host = FakeHost(first.host_socket, first.token, script).start()
        try:
            first.start()
            second = Sidecar(base)
            second.api_socket = str(base / "api2.sock")
            out = self._run(second.launch_line())
            self.assertEqual(out.returncode, 75, out.stderr)
        finally:
            first.stop()
            host.stop()
            cleanup(base)


if __name__ == "__main__":
    unittest.main()
