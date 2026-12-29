"""The contract with Electron, in-process: the token check, the launch line,
the identity header and the proxy's frames (UA-596, UA-599)."""
import ast
import base64
import json
import os
import re
import time
import unittest
from pathlib import Path

from hosts.mac import auth, config, frames, identity


class AuthTest(unittest.TestCase):
    """Auth contract v2."""

    def sign(self, token, method="GET", target="/x", partition=None, at=None, nonce=None):
        nonce = nonce or os.urandom(16).hex()
        at = str(int(at if at is not None else time.time()))
        return nonce, at, auth.mac(token, method, target, nonce, at, partition or "")

    def test_the_mac_covers_method_target_nonce_time_and_partition(self):
        token = os.urandom(32)
        verifier = auth.Verifier(token)
        nonce, at, good = self.sign(token, "POST", "/api/v1/runs/r/stream?fromSeq=3", "cust-1")
        self.assertFalse(verifier.verify("GET", "/api/v1/runs/r/stream?fromSeq=3", nonce, at, good, "cust-1"))
        self.assertFalse(verifier.verify("POST", "/api/v1/runs/r/stream", nonce, at, good, "cust-1"))
        self.assertFalse(verifier.verify("POST", "/api/v1/runs/r/stream?fromSeq=3", nonce, at, good, "cust-2"))
        self.assertFalse(verifier.verify("POST", "/api/v1/runs/r/stream?fromSeq=3", nonce, at, good, None))
        self.assertTrue(verifier.verify("POST", "/api/v1/runs/r/stream?fromSeq=3", nonce, at, good, "cust-1"))
        self.assertFalse(verifier.verify("POST", "/api/v1/runs/r/stream?fromSeq=3", nonce, at, good, "cust-1"))

    def test_the_path_alone_is_not_enough(self):
        token = os.urandom(32)
        nonce, at, path_only = self.sign(token, target="/x")
        self.assertFalse(auth.Verifier(token).verify("GET", "/x?a=1", nonce, at, path_only))

    def test_a_time_outside_five_minutes_is_refused(self):
        token = os.urandom(32)
        for skew in (-301, 301):
            nonce, at, good = self.sign(token, at=time.time() + skew)
            self.assertFalse(auth.Verifier(token).verify("GET", "/x", nonce, at, good))
        nonce, at, good = self.sign(token, at=time.time() - 290)
        self.assertTrue(auth.Verifier(token).verify("GET", "/x", nonce, at, good))

    def test_malformed_and_non_ascii_headers_are_refused(self):
        token = os.urandom(32)
        nonce, at, good = self.sign(token)
        verifier = auth.Verifier(token)
        for args in ((nonce.upper(), at, good), (nonce, "12.5", good), (nonce, at, good + "0"),
                     (nonce, at, "é" * 64), ("é" * 32, at, good), (nonce, at, good, "cust/1"), (nonce, at, good, "ü")):
            self.assertFalse(verifier.verify("GET", "/x", *args), args)

    def test_a_full_nonce_store_refuses_instead_of_forgetting(self):
        now = [1000.0]
        cache = auth.NonceCache(capacity=2, clock=lambda: now[0])
        self.assertTrue(cache.first_use("a", 1000))
        self.assertTrue(cache.first_use("b", 990))
        self.assertFalse(cache.first_use("c", 1000))
        self.assertFalse(cache.first_use("a", 1000))
        now[0] = 1291
        self.assertTrue(cache.first_use("c", 1291))
        self.assertFalse(cache.first_use("a", 1000))
        self.assertEqual(len(cache), 2)
        self.assertEqual((auth.NONCE_CAPACITY, auth.SKEW_SEC), (200_000, 300))

    def test_a_nonce_is_kept_until_its_signed_time_plus_the_window(self):
        now = [1000.0]
        cache = auth.NonceCache(clock=lambda: now[0])
        self.assertTrue(cache.first_use("n", 1000))
        now[0] = 1299
        self.assertFalse(cache.first_use("n", 1000))
        now[0] = 1301
        self.assertTrue(cache.first_use("n", 1301))

    def test_outgoing_headers_verify(self):
        token = os.urandom(32)
        headers = auth.headers(token, "GET", "/coding/jobs/j/events?from=2", "cust-1")
        self.assertEqual(headers["X-Engine-Partition"], "cust-1")
        self.assertTrue(auth.Verifier(token).verify("GET", "/coding/jobs/j/events?from=2", headers["X-Engine-Nonce"],
                                                    headers["X-Engine-Time"], headers["X-Engine-Auth"], "cust-1"))

    def test_a_host_call_outside_any_partition_is_not_sent(self):
        import httpx

        from hosts.mac.hostclient import EngineAuth, NoPartition

        sent = []
        client = httpx.Client(transport=httpx.MockTransport(lambda r: sent.append(r) or httpx.Response(200)),
                              auth=EngineAuth(os.urandom(32)), base_url="http://engine-host")
        with self.assertRaises(NoPartition):
            client.post("/mcp/servers/files/call")
        from ports import partition

        with partition.use("cust-9"):
            client.post("/mcp/servers/files/call")
        self.assertEqual(sent[0].headers["x-engine-partition"], "cust-9")


class WebSocketRefusalTest(unittest.TestCase):
    def _refuse(self, extensions):
        import asyncio

        sent = []

        async def app(scope, receive, send):
            raise AssertionError("an unsigned upgrade reached the app")

        async def send(message):
            sent.append(message)

        scope = {"type": "websocket", "path": "/vendor/openai/v1/realtime", "headers": [], "extensions": extensions}
        asyncio.run(auth.AuthMiddleware(app, auth.Verifier(b"k"))(scope, None, send))
        return sent

    def test_an_unsigned_upgrade_gets_401_before_the_handshake(self):
        sent = self._refuse({"websocket.http.response": {}})
        self.assertEqual((sent[0]["type"], sent[0]["status"]), ("websocket.http.response.start", 401))

    def test_without_the_extension_it_is_closed_with_1008(self):
        self.assertEqual(self._refuse({}), [{"type": "websocket.close", "code": 1008}])


class LaunchLineTest(unittest.TestCase):
    def line(self, **over):
        raw = {"token": base64.b64encode(os.urandom(32)).decode(), "apiSocket": "/tmp/a.sock",
               "hostSocket": "/tmp/h.sock", "dataDir": "/tmp/d", "modelsDir": "/tmp/m", "engineVersion": "1.2.3",
               **over}
        return json.dumps(raw)

    def test_a_good_line(self):
        line = self.line()
        launch = config.parse(line, "1.2.3")
        self.assertEqual(launch.token, json.loads(line)["token"].encode())
        self.assertEqual(len(base64.b64decode(launch.token)), 32)
        self.assertEqual(launch.db_path, "/tmp/d/engine.sqlite")
        self.assertNotIn("token", repr(launch))
        self.assertIsNone(launch.downloaded_models_dir)
        self.assertEqual(config.parse(self.line(downloadedModelsDir="/tmp/more"), "1.2.3").downloaded_models_dir, "/tmp/more")

    def test_refusals(self):
        for line in (self.line(engineVersion="9"), self.line(token="!!"), self.line(token=base64.b64encode(b"x").decode()),
                     self.line(apiSocket="rel.sock"), self.line(apiSocket="/" + "a" * 110), self.line(dataDir=""),
                     self.line(downloadedModelsDir="more"),
                     "[]", "nope"):
            with self.assertRaises(config.LaunchError):
                config.parse(line, "1.2.3")

class IdentityTest(unittest.TestCase):
    def test_modes_and_partitions(self):
        self.assertEqual(identity.parse('{"mode":"local","partition":"local","user":null}').partition, "local")
        signed = identity.parse('{"mode":"signedIn","partition":"cust-1","user":{"id":"u"}}')
        self.assertEqual((signed.mode, signed.partition), ("signedIn", "cust-1"))
        for bad in ("", "{}", '{"mode":"x","partition":"local"}', '{"mode":"local","partition":"cust-1"}',
                    '{"mode":"cached","partition":"a/b"}'):
            with self.assertRaises(ValueError):
                identity.parse(bad)

class FramesTest(unittest.TestCase):
    def test_events_become_the_proxys_frames(self):
        relay = frames.Relay()
        out = []
        for seq, event in enumerate([
            {"activity": {"type": "turn.start", "at": 0}}, {"content": "Hel"}, {"content": "lo"},
            {"activity": {"type": "step.detail"}}, {"usage": {"input_tokens": 3}}, {"web_sources": [{"index": 1}]},
            {"awaiting_input": {"type": "human_check"}}, {"status": "completed", "run_id": "r", "generated_response": "Hello",
                                                          "generated_artifacts": []},
        ], start=1):
            out += [json.loads(f) for f in relay.feed(seq, event)]
        self.assertEqual([f["t"] for f in out], ["ac", "c", "c", "ws", "ai"])
        self.assertEqual([f["s"] for f in out], [1, 2, 3, 6, 7])
        self.assertEqual(json.loads(relay.done()), {"t": "done", "status": "ok", "s": 8})
        self.assertEqual(relay.text, "Hello")
        self.assertEqual(relay.usage, {"input_tokens": 3})

    def test_a_restarted_run_gives_its_answer_from_the_terminal_event(self):
        relay = frames.Relay()
        relay.feed(1, {"content": "partial"})
        self.assertEqual(json.loads(relay.feed(2, {"run_restarted": True})[0])["t"], "cr")
        out = [json.loads(f) for f in relay.feed(3, {"status": "completed", "run_id": "r", "generated_response": "Full"})]
        self.assertEqual(out, [{"t": "c", "v": "Full", "s": 3}])

    def test_an_error_ends_with_its_code(self):
        relay = frames.Relay()
        out = [json.loads(f) for f in relay.feed(4, {"status": "error", "run_id": "r", "error": "No key",
                                                     "code": "TURN_NO_KEY", "params": {"vendor": "openai"}})]
        self.assertEqual(out, [{"t": "err", "v": "No key", "c": "TURN_NO_KEY", "p": {"vendor": "openai"}, "s": 4}])
        self.assertEqual(json.loads(relay.done())["status"], "error")
        self.assertEqual(json.loads(frames.run_frame("r", 0, 1200)), {"t": "run", "v": "r", "ms": 1200, "s": 0})


class CloudCallsTest(unittest.TestCase):
    """The host socket is the only way to our API, and the app sends on the listed calls alone."""

    @staticmethod
    def paths():
        """Every path under /api/v1 or /cloud that the code of hosts/mac names, by module. Docstrings are not code."""
        host = Path(__file__).parents[1]
        found: dict[str, set[str]] = {}
        for source in host.rglob("*.py"):
            name = source.relative_to(host).as_posix()
            if name.startswith("tests/"):
                continue
            tree = ast.parse(source.read_text())
            passed = {id(node.value) for node in ast.walk(tree) if isinstance(node, ast.Expr)}
            for node in ast.walk(tree):
                if id(node) in passed:
                    continue
                if isinstance(node, ast.JoinedStr):
                    passed |= {id(part) for part in node.values}
                    text = "".join(part.value if isinstance(part, ast.Constant) else "{}" for part in node.values)
                elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                    text = node.value
                else:
                    continue
                if re.match(r"/(api/v1|cloud)(/|$)", text):
                    found.setdefault(name, set()).add(re.sub(r"\{[^}]*\}", "{device}", text.split("?")[0]))
        return found

    def test_the_engine_calls_nothing_beyond_the_list_and_no_vector_leaves_the_mac(self):
        fixture = Path(__file__).parent / "fixtures" / "cloud_routes.json"
        listed = {route.split(" ")[1] for route in json.loads(fixture.read_text())}
        paths = self.paths()
        # What routes/ names it serves itself; the prefix alone is a router's.
        called = {path for name, found in paths.items() if not name.startswith("routes/") for path in found
                  if path.startswith("/api/v1/")}
        self.assertEqual(called, listed - {"/health"})
        self.assertEqual([path for path in listed if "vector" in path], [])

    def test_only_the_wire_and_the_files_go_to_the_cloud(self):
        """A module that names neither path has no way there, routes/ among them."""
        paths = self.paths()
        self.assertEqual({name: sorted(path for path in found if path.startswith("/cloud"))
                          for name, found in paths.items() if any(path.startswith("/cloud") for path in found)},
                         {"sync/wire.py": ["/cloud"], "sync/blobs.py": ["/cloud/file"]})


if __name__ == "__main__":
    unittest.main()
