"""The relay contract (UA-610): what the sidecar answers the calls Electron's
facade relays to it, recorded once in a golden file the desktop app's relay
test replays (desktop-app/test/facade/fixtures/relay.golden.json, the UA-569
pattern). A change on either side fails a test until the golden is written
again with WRITE_RELAY_GOLDEN=1 and both sides agree."""
import json
import os
import unittest

from hosts.mac.tests.harness import IDENTITY, ROOT, FakeHost, Script, Sidecar, cleanup, short_dir

GOLDEN = ROOT.parent / "desktop-app" / "test" / "facade" / "fixtures" / "relay.golden.json"

# Each case: what the relay sends (method, path and query, whether it carries
# X-Identity, a JSON body) and, recorded, what the sidecar answers.
CASES = [
    {"name": "a route no router serves", "method": "GET", "path": "/api/v1/conversations?space=build", "identity": True},
    {"name": "a served path with another method", "method": "GET", "path": "/api/v1/generate-text-stream", "identity": True},
    {"name": "an unknown route needs no identity", "method": "DELETE", "path": "/api/v1/developer/api-keys/k1", "identity": False},
    {"name": "a turn without an identity", "method": "POST", "path": "/api/v1/generate-text-stream", "identity": False, "body": {}},
    {"name": "a turn with a body that is not an object", "method": "POST", "path": "/api/v1/generate-text-stream", "identity": True, "body": []},
    {"name": "a turn with no vendor", "method": "POST", "path": "/api/v1/generate-text-stream", "identity": True,
     "body": {"prompt": {"prompt": "hi"}, "aiConfig": {}}},
    {"name": "a cancel of nothing", "method": "POST", "path": "/api/v1/generations/cancel?responseMessageId=m-none", "identity": True},
    {"name": "a reattach to a run this partition doesn't have", "method": "GET", "path": "/api/v1/runs/run_none/stream?fromSeq=0", "identity": True},
]


def answer(sidecar: Sidecar, case: dict) -> dict:
    headers = {"X-Identity": IDENTITY} if case["identity"] else {}
    with sidecar.client() as c:
        kwargs = {"json": case["body"]} if "body" in case else {}
        response = c.request(case["method"], case["path"], headers=headers, **kwargs)
    try:
        body = response.json()
    except ValueError:
        body = response.text
    return {"status": response.status_code, "contentType": response.headers.get("content-type", "").split(";")[0],
            "body": body}


class RelayContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = short_dir("rly")
        cls.sidecar = Sidecar(cls.base)
        cls.host = FakeHost(cls.sidecar.host_socket, cls.sidecar.token, Script()).start()
        cls.sidecar.start()

    @classmethod
    def tearDownClass(cls):
        cls.sidecar.stop()
        cls.host.stop()
        cleanup(cls.base)

    def test_the_sidecar_answers_the_relay_as_the_golden_says(self):
        recorded = [{**case, "answer": answer(self.sidecar, case)} for case in CASES]
        if os.environ.get("WRITE_RELAY_GOLDEN") == "1":
            GOLDEN.write_text(json.dumps(recorded, indent=2) + "\n")
        self.assertEqual(json.loads(GOLDEN.read_text()), recorded)

    def test_every_unknown_route_answers_the_one_code(self):
        for case in json.loads(GOLDEN.read_text()):
            if case["answer"]["status"] == 404 and case["answer"]["body"].get("code") == "ENGINE_ROUTE_UNKNOWN":
                self.assertEqual(case["answer"]["body"], {"code": "ENGINE_ROUTE_UNKNOWN"})
        self.assertGreaterEqual(sum(1 for c in json.loads(GOLDEN.read_text())
                                    if c["answer"]["body"] == {"code": "ENGINE_ROUTE_UNKNOWN"}), 3)
