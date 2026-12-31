"""The sidecar as Electron runs it: the launch line, the token on every
request, health and version, and a Chat turn against a fake gateway (UA-596,
UA-599)."""
import fcntl
import json
import os
import stat
import struct
import sys
import time
import unittest
from pathlib import Path

import httpx

from hosts.mac import auth, exit_codes
from hosts.mac.tests.harness import (
    IDENTITY, MODELS_DIR, FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn,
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
        from hosts.mac.rag import GRANITE

        have_granite = bool(MODELS_DIR) and os.path.exists(os.path.join(MODELS_DIR, GRANITE, "manifest.json"))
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

    @unittest.skipUnless(sys.platform == "darwin", "the Mac host's file locks")
    def test_the_engine_keeps_its_lock_on_the_database_file(self):
        """SQLite's shared lock on the file is what tells a connection closing in
        another process that it is not the last one, so it leaves the WAL. The
        engine must hold it once started: a bare open and close of the file
        (prepare_file, run again by the durable runtime's migrate) drops every
        lock the process has on it."""
        shared_first = 0x40000000 + 2
        fd = os.open(os.path.join(self.sidecar.data_dir, "engine.sqlite"), os.O_RDWR)
        try:
            # struct flock on Darwin: l_start, l_len, l_pid, l_type, l_whence
            probe = struct.pack("qqihh", shared_first, 510, 0, fcntl.F_WRLCK, os.SEEK_SET)
            _, _, pid, kind, _ = struct.unpack("qqihh", fcntl.fcntl(fd, fcntl.F_GETLK, probe))
        finally:
            os.close(fd)
        self.assertEqual((kind, pid), (fcntl.F_RDLCK, self.sidecar.proc.pid))

    def _raw(self, path, headers):
        with httpx.Client(transport=httpx.HTTPTransport(uds=self.sidecar.api_socket), base_url="http://engine") as c:
            return c.get(path, headers=headers)

    def _signed(self, token, path="/engine/health", partition=None, at=None, nonce=None):
        nonce = nonce or os.urandom(16).hex()
        at = str(int(at if at is not None else time.time()))
        headers = {"X-Engine-Nonce": nonce, "X-Engine-Time": at,
                   "X-Engine-Auth": auth.mac(token, "GET", path, nonce, at, partition or "")}
        if partition:
            headers["X-Engine-Partition"] = partition
        return headers

    def test_a_request_without_the_token_is_refused_and_closed(self):
        response = self._raw("/engine/health", {})
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.headers.get("connection"), "close")
        self.assertEqual(self._raw("/engine/health", self._signed(b"x" * 32)).status_code, 401)
        stale = self._signed(self.sidecar.token, at=time.time() - 400)
        self.assertEqual(self._raw("/engine/health", stale).status_code, 401)
        good = self._signed(self.sidecar.token)
        lines = [b"GET /engine/health HTTP/1.1", b"Host: engine"]
        lines += [f"{k}: {v}".encode() for k, v in good.items() if k != "X-Engine-Auth"]
        lines += [b"X-Engine-Auth: " + b"\xe9" * 64, b"", b""]
        import socket

        with socket.socket(socket.AF_UNIX) as sock:
            sock.connect(self.sidecar.api_socket)
            sock.sendall(b"\r\n".join(lines))
            reply = sock.recv(4096)
        self.assertTrue(reply.startswith(b"HTTP/1.1 401"), reply[:80])
        self.assertIn(b"connection: close", reply.lower())

    def test_a_replayed_nonce_is_refused(self):
        headers = self._signed(self.sidecar.token)
        self.assertEqual(self._raw("/engine/health", headers).status_code, 200)
        self.assertEqual(self._raw("/engine/health", headers).status_code, 401)

    def test_a_partition_other_than_the_identitys_is_refused(self):
        headers = {**self._signed(self.sidecar.token, "/engine/version", partition="cust-1"), "X-Identity": IDENTITY}
        self.assertEqual(self._raw("/engine/version", headers).status_code, 401)
        headers = {**self._signed(self.sidecar.token, "/engine/version", partition="local"), "X-Identity": IDENTITY}
        self.assertEqual(self._raw("/engine/version", headers).status_code, 200)

    def test_an_api_request_needs_an_identity(self):
        with self.sidecar.client() as c:
            response = c.post("/api/v1/generate-text-stream", json={})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {"code": "ENGINE_IDENTITY_MISSING"})

    def test_a_path_no_module_answers_is_a_code_the_relay_falls_back_on(self):
        for method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            with self.sidecar.client() as c:
                response = c.request(method, "/api/v1/no-such-route/x?y=1")
            self.assertEqual((response.status_code, response.json()), (404, {"code": "ENGINE_ROUTE_UNKNOWN"}), method)

    def test_a_search_path_is_not_taken_for_an_item_of_that_name(self):
        # /parts/search must reach the search module, not /parts/{part_id} with "search" as the id (I-9 phase 3 verification).
        response = self.sidecar.get("/api/v1/parts/search", params={"scope": "nope"}, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.json()["code"], "PART_SCOPE_UNKNOWN")
        response = self.sidecar.get("/api/v1/instructions/search", params={"q": "hello"}, headers={"X-Identity": IDENTITY})
        self.assertEqual(response.status_code, 200, response.text)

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
        self.assertEqual(self.script.calls[-1]["partition"], "local")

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

    def test_an_attachment_of_another_account_is_refused(self):
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"}, "conversationId": "", "client": "mac",
                "prompt": {"prompt": "look", "attachments": [
                    {"attachmentId": "a1", "s3Key": "customers/cust-9/attachments/a1", "mediaType": "image/png"}]}}
        response = self.sidecar.post("/api/v1/generate-text-stream", json=body)
        self.assertEqual((response.status_code, response.json()["code"]), (400, "GENERATION_ATTACHMENT_NOT_OWNED"))

    def test_an_unknown_conversation_is_refused_as_the_proxy_refuses_it(self):
        body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"},
                "prompt": {"prompt": "hi"}, "conversationId": "nope", "client": "mac"}
        response = self.sidecar.post("/api/v1/generate-text-stream", json=body)
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json()["code"], "CONVERSATION_WRITE_FORBIDDEN")


class LaunchTest(unittest.TestCase):
    def test_the_exit_codes_are_the_apps_and_none_is_sandbox_execs(self):
        apps = json.loads((Path(__file__).parent / "fixtures" / "exit_codes.json").read_text())
        ours = {name: value for name, value in vars(exit_codes).items() if name.isupper()}
        self.assertEqual(ours, apps)
        self.assertEqual([v for v in ours.values() if 64 <= v <= 78], [])

    def test_a_different_engine_version_is_refused(self):
        base = short_dir("eng")
        try:
            sidecar = Sidecar(base)
            out = sidecar.run(sidecar.launch_line(engineVersion="0.0.0-other"))
            self.assertEqual(out.returncode, exit_codes.VERSION, out.stderr)
            self.assertFalse(os.path.exists(sidecar.api_socket))
        finally:
            cleanup(base)

    def test_a_file_from_a_newer_engine_and_a_blocked_socket_path_have_their_codes(self):
        import sqlite3

        from hosts.mac import db

        base = short_dir("eng")
        try:
            sidecar = Sidecar(base)
            path = os.path.join(sidecar.data_dir, "engine.sqlite")
            db.migrate(path)
            conn = sqlite3.connect(path)
            conn.execute("UPDATE engine_meta SET value = '999' WHERE key = 'schema_version'")
            conn.commit()
            conn.close()
            self.assertEqual(sidecar.run(sidecar.launch_line()).returncode, exit_codes.SCHEMA_TOO_NEW)
            os.unlink(path)
            with open(sidecar.api_socket, "w") as f:
                f.write("not a socket")
            out = sidecar.run(sidecar.launch_line())
            self.assertEqual(out.returncode, exit_codes.STARTUP, out.stderr)
        finally:
            cleanup(base)

    def test_a_bad_launch_line_is_refused(self):
        base = short_dir("eng")
        self.addCleanup(cleanup, base)
        sidecar = Sidecar(base)
        self.assertEqual(sidecar.run("not json\n").returncode, exit_codes.BAD_LAUNCH)
        self.assertEqual(sidecar.run(json.dumps({"token": "x"}) + "\n").returncode, exit_codes.BAD_LAUNCH)

    def test_a_second_engine_on_the_same_data_folder_is_refused(self):
        base = short_dir("eng")
        script = Script()
        first = Sidecar(base)
        host = FakeHost(first.host_socket, first.token, script).start()
        try:
            first.start()
            second = Sidecar(base)
            second.api_socket = str(second.socket_dir / "api2.sock")
            out = second.run(second.launch_line())
            self.assertEqual(out.returncode, exit_codes.LOCKED, out.stderr)
        finally:
            first.stop()
            host.stop()
            # A graceful stop leaves no traceback behind: crash reports are flushed before DBOS takes the executor.
            self.assertNotIn("Traceback", first.logs())
            self.assertNotIn("shutdown failed", first.logs())
            cleanup(base)


if __name__ == "__main__":
    unittest.main()
