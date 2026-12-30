"""A whole sync by the real sidecar in the sandbox the app runs it in (UA-829):
a chat with a file each way, through the fake app to a fake of our API and its
bucket (harness.FakeCloud), and what happens while our API can't be reached.
Every call it makes is one the app sends on, and no token reaches it."""
import json
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from hosts.mac.tests.fake_sync_server import FakeSyncServer
from hosts.mac.tests.harness import FakeCloud, FakeHost, Script, Sidecar, cleanup, short_dir

P = "cust-1"
USER = {"id": P, "name": "Ana", "email": None}
IDENTITY = {"X-Identity": json.dumps({"mode": "signedIn", "partition": P, "user": USER})}
THIS_MAC = {"X-Identity": json.dumps({"mode": "local", "partition": "local", "user": {"id": "local", "name": "This Mac"}})}
RUNNER = "99999999-9999-4999-8999-999999999999"
THEIRS = "33333333-3333-4333-8333-333333333333"
# More than one read of the file or of the socket.
PHOTO = b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 4096
SCAN = b"%PDF-1.4\n" + bytes(reversed(range(256))) * 4096


def key_for(attachment_id: str) -> str:
    return f"customers/{P}/attachments/{attachment_id}"


class SidecarSyncTest(unittest.TestCase):
    def setUp(self):
        self.base = short_dir("syn")
        self.addCleanup(cleanup, self.base)
        self.api = FakeSyncServer()
        self.script = Script()
        self.cloud = self.script.cloud = FakeCloud(self.api, RUNNER)
        self.cloud.token = "at-" + "decoy" * 8
        self.sidecar = Sidecar(self.base, env={"ENGINE_SYNC_DEBOUNCE_MS": "200", "ENGINE_SYNC_PROBE_MS": "300", "ENGINE_SYNC_BACKOFF_MS": "60000"})
        self.host = FakeHost(self.sidecar.host_socket, self.sidecar.token, self.script).start()
        self.addCleanup(self.host.stop)
        self.sidecar.start()
        self.addCleanup(self.sidecar.stop)

    def sign_in(self) -> None:
        answer = self.sidecar.post("/engine/sync/account", json={"mode": "signedIn", "partition": P, "user": USER, "runnerId": RUNNER,
                                                                 "deviceName": "Test Mac"})
        self.assertEqual(answer.status_code, 200)

    def wait(self, what: str, ready, timeout: float = 30.0):
        deadline = time.time() + timeout
        while not (found := ready()):
            if time.time() > deadline:
                self.fail(f"{what}: {self.sidecar.get('/engine/sync/status').json()} {self.cloud.calls}\n{self.sidecar.logs()[-3000:]}")
            time.sleep(0.05)
        return found

    def chat_with(self, data: bytes, media_type: str) -> str:
        """A turn here with a file; the file's key."""
        presigned = self.sidecar.post("/api/v1/attachments", headers=IDENTITY,
                                      json={"fileName": "photo", "mediaType": media_type, "sizeBytes": len(data)}).json()
        with self.sidecar.client() as c:
            self.assertEqual(c.put(presigned["uploadUrl"], content=data, headers={**IDENTITY, "Content-Type": media_type}).status_code, 200)
        turn = self.sidecar.post("/api/v1/generate-text", headers=IDENTITY, json={
            "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}], "conversationId": "", "client": "mac",
            "prompt": {"prompt": "What is this?", "attachments": [
                {"attachmentId": presigned["attachmentId"], "s3Key": presigned["s3Key"], "mediaType": media_type, "filename": "photo"}]}})
        self.assertEqual(turn.status_code, 200, turn.text)
        return presigned["s3Key"]

    def test_a_chat_and_its_file_cross_both_ways(self):
        theirs = key_for(str(uuid.uuid4()))
        self.api.blobs[theirs] = SCAN
        self.api.put_conversation({"id": THEIRS, "title": "From the web", "space": "chat", "createdAt": "2026-12-01T00:00:00.000Z",
                                   "updatedAt": "2026-12-01T00:00:00.000Z"})
        self.api.put_message({"id": str(uuid.uuid4()), "conversationId": THEIRS, "role": "user", "text": "see",
                              "attachments": [{"attachmentId": theirs.rsplit("/", 1)[-1], "s3Key": theirs, "mediaType": "application/pdf", "filename": None}]})
        mine = self.chat_with(PHOTO, "image/png")
        self.sign_in()

        self.wait("the file goes up", lambda: mine in self.api.blobs)
        self.assertTrue(self.api.blobs[mine] == PHOTO, "the file arrives as it was")
        self.assertEqual(self.api.blob_types[mine], "image/png")
        self.assertIn("What is this?", [m["text"] for m in self.api.messages.values()])
        here = self.base / "data" / "blobs" / theirs
        self.wait("the file comes down", here.exists)
        self.assertTrue(here.read_bytes() == SCAN, "the file arrives as it was")
        status = self.wait("the sync settles", lambda: (s := self.sidecar.get("/engine/sync/status").json())["phase"] == "idle" and s)
        self.assertEqual((status["lastError"], status["pendingCount"]), (None, 0))
        self.assertIsNotNone(status["lastSyncAt"])

        self.wait("the keys are asked for", lambda: f"GET /api/v1/devices/{RUNNER}/keys" in self.cloud.calls)
        self.assertEqual(self.cloud.refused, [], "the app sends on every call the sidecar makes")
        self.assertNotIn(self.cloud.token, self.sidecar.logs())
        for name in ("engine.sqlite", "engine.sqlite-wal"):
            path = self.base / "data" / name
            self.assertNotIn(self.cloud.token.encode(), path.read_bytes() if path.exists() else b"")

    def test_nothing_of_this_mac_goes_up_before_it_is_attached_and_nothing_attached_before_the_app_asks_for_a_run(self):
        """The app attaches This Mac's rows once the person said yes to its question, and moves the keys
        after them: neither the sign-in nor the attach may send anything ahead of that (UA-663)."""
        def projects() -> list:
            return sorted(p["name"] for p in self.api.projects.values())

        def make(name: str, identity: dict) -> None:
            self.assertLess(self.sidecar.post("/api/v1/project", json={"name": name, "space": "build"}, headers=identity).status_code, 300)

        def now() -> None:
            self.assertEqual(self.sidecar.post("/engine/sync/now").json()["lastError"], None)

        def idle() -> bool:
            return self.sidecar.get("/engine/sync/status").json()["phase"] == "idle"

        make("This Mac's", THIS_MAC)
        self.sign_in()
        # None is asked for before the attach: a run asked for during another is queued behind it, and would take what is attached.
        self.wait("the sign-in's run ends", lambda: self.sidecar.get("/engine/sync/status").json()["lastSyncAt"] and idle())
        make("The account's", IDENTITY)
        self.wait("the account's own goes up, and that run ends", lambda: projects() == ["The account's"] and idle())

        attached = self.sidecar.post("/engine/partitions/attach", json={"from": "local", "to": P})
        self.assertEqual(attached.status_code, 200, attached.text)
        # Several times the wait after a write, which is what would start a run here.
        time.sleep(1.0)
        self.assertEqual(projects(), ["The account's"])
        now()
        self.assertEqual(projects(), ["The account's", "This Mac's"])

    def test_a_chat_has_the_clouds_time_when_this_macs_clock_is_an_hour_off(self):
        self.cloud.ahead_s = lambda: 3600.0
        self.sign_in()
        self.wait("the sign-in's run ends", lambda: (s := self.sidecar.get("/engine/sync/status").json())["lastSyncAt"] and s["phase"] == "idle")
        self.chat_with(PHOTO, "image/png")
        conn = self.sidecar.db()
        try:
            rows = [json.loads(body) for (body,) in conn.execute("SELECT body FROM items WHERE account_id = ? AND tbl = 'Message'", (P,))]
        finally:
            conn.close()
        self.assertEqual(sorted(row["role"] for row in rows), ["assistant", "user"])
        for row in rows:
            ahead_s = datetime.fromisoformat(row["createdAt"]).timestamp() - time.time()
            self.assertAlmostEqual(ahead_s, 3600, delta=60, msg=row["role"])

    def test_a_reply_and_the_syncs_that_run_meanwhile_dont_wait_for_each_other(self):
        """A run publishes and saves its state all along, and each sync keeps where it is: when one had the file while it
        waited for the other, the engine answered nothing for a minute."""
        self.script.answers["Tell me"] = "word " * 300
        self.script.delay_sec = 0.01
        self.sign_in()
        self.wait("the sign-in's run ends", lambda: self.sidecar.get("/engine/sync/status").json()["lastSyncAt"])
        with ThreadPoolExecutor(1) as beside:
            turn = beside.submit(self.sidecar.post, "/api/v1/generate-text", headers=IDENTITY, json={
                "aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-test"}], "conversationId": "", "client": "mac", "prompt": {"prompt": "Tell me"}})
            while not turn.done():
                self.assertEqual(self.sidecar.post("/engine/sync/now").json()["lastError"], None)
        self.assertEqual(turn.result().status_code, 200, turn.result().text)
        self.assertNotIn("database is locked", self.sidecar.logs())

    def test_without_a_connection_it_waits_and_syncs_once_our_api_answers(self):
        self.api.drops = 3
        self.sign_in()
        self.wait("it is offline", lambda: any(s["phase"] == "offline" and s["lastError"] == "SYNC_UNREACHABLE" for s in self.script.sync_statuses))
        self.wait("it syncs", lambda: self.sidecar.get("/engine/sync/status").json()["lastSyncAt"])


if __name__ == "__main__":
    unittest.main()
