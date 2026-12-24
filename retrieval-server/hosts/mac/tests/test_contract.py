"""The contract with Electron, in-process: the token check, the launch line,
the identity header and the proxy's frames (UA-596, UA-599)."""
import base64
import json
import os
import unittest

from hosts.mac import auth, config, frames, identity


class AuthTest(unittest.TestCase):
    def test_the_mac_covers_method_target_and_nonce(self):
        token = os.urandom(32)
        verifier = auth.Verifier(token)
        nonce = os.urandom(16).hex()
        good = auth.mac(token, "POST", "/api/v1/runs/r/stream?fromSeq=3", nonce)
        self.assertFalse(verifier.verify("GET", "/api/v1/runs/r/stream", "fromSeq=3", nonce, good))
        self.assertTrue(verifier.verify("POST", "/api/v1/runs/r/stream", "fromSeq=3", nonce, good))
        self.assertFalse(verifier.verify("POST", "/api/v1/runs/r/stream", "fromSeq=3", nonce, good))

    def test_a_mac_over_the_path_alone_is_accepted(self):
        token = os.urandom(32)
        nonce = os.urandom(16).hex()
        self.assertTrue(auth.Verifier(token).verify("GET", "/x", "a=1", nonce, auth.mac(token, "GET", "/x", nonce)))

    def test_a_malformed_nonce_is_refused(self):
        token = os.urandom(32)
        for nonce in ("", "zz" * 16, "ab" * 15, "AB" * 16):
            self.assertFalse(auth.Verifier(token).verify("GET", "/x", "", nonce, auth.mac(token, "GET", "/x", nonce)))

    def test_nonces_are_kept_ten_minutes_and_at_most_ten_thousand(self):
        now = [0.0]
        cache = auth.NonceCache(capacity=3, ttl=600, clock=lambda: now[0])
        self.assertTrue(cache.first_use("a"))
        self.assertFalse(cache.first_use("a"))
        now[0] = 601
        self.assertTrue(cache.first_use("a"))
        for n in "bcd":
            cache.first_use(n)
        self.assertEqual(len(cache), 3)
        self.assertEqual((auth.NONCE_CAPACITY, auth.NONCE_TTL_SEC), (10_000, 600.0))

    def test_outgoing_headers_verify(self):
        token = os.urandom(32)
        headers = auth.headers(token, "GET", "/coding/jobs/j/events?from=2")
        self.assertTrue(auth.Verifier(token).verify("GET", "/coding/jobs/j/events", "from=2",
                                                    headers["X-Engine-Nonce"], headers["X-Engine-Auth"]))

class LaunchLineTest(unittest.TestCase):
    def line(self, **over):
        raw = {"token": base64.b64encode(os.urandom(32)).decode(), "apiSocket": "/tmp/a.sock",
               "hostSocket": "/tmp/h.sock", "dataDir": "/tmp/d", "modelsDir": "/tmp/m", "engineVersion": "1.2.3",
               **over}
        return json.dumps(raw)

    def test_a_good_line(self):
        launch = config.parse(self.line(), "1.2.3")
        self.assertEqual(len(launch.token), 32)
        self.assertEqual(launch.db_path, "/tmp/d/engine.sqlite")
        self.assertNotIn("token", repr(launch))

    def test_refusals(self):
        for line in (self.line(engineVersion="9"), self.line(token="!!"), self.line(token=base64.b64encode(b"x").decode()),
                     self.line(apiSocket="rel.sock"), self.line(apiSocket="/" + "a" * 110), self.line(dataDir=""),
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

if __name__ == "__main__":
    unittest.main()
