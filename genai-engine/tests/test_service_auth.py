"""The service identity on the proxy-to-engine hop (UA-679): every route but
/health and /metrics needs a fresh, unreplayed HMAC over the request, and a
customer_id the body or query names must be the signed one. The canonical
form is pinned by tests/fixtures/service_auth_vectors.json, which the proxy's
EngineServiceAuthTest checks too.

Run with `python -m unittest tests.test_service_auth`.
"""
import json
import os
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from fastapi import APIRouter, Request, WebSocket
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import service_auth
from tests.service_auth_support import guarded_app, signed_client, signed_headers

VECTORS = os.path.join(os.path.dirname(__file__), "fixtures", "service_auth_vectors.json")

router = APIRouter()


def _who(request) -> dict:
    found = service_auth.identity(request)
    return {"customer": found.customer_id, "client_app": found.client_app, "runner": found.runner_id,
            "scope": found.scope, "signed": found.signed}


@router.post("/echo")
async def echo_post(request: Request):
    await request.body()
    return _who(request)


@router.get("/echo")
async def echo_get(request: Request):
    return _who(request)


@router.get("/health")
async def health():
    return {"status": "healthy"}


@router.get("/metrics")
async def metrics():
    return {"metrics": True}


@router.websocket("/ws")
async def ws(websocket: WebSocket):
    await websocket.accept()
    await websocket.send_json(_who(websocket))
    await websocket.close()


def post(client, path="/echo", body=b'{"q":1}', headers=None, **sign):
    return client.post(path, content=body, headers={**signed_headers("POST", path, body, **sign), **(headers or {})})


class VectorsTest(unittest.TestCase):
    def test_every_shared_vector_signs_to_its_signature(self):
        with open(VECTORS) as f:
            doc = json.load(f)
        self.assertGreaterEqual(len(doc["vectors"]), 5)
        for v in doc["vectors"]:
            with self.subTest(v["name"]):
                body = v["body"].encode("utf-8")
                self.assertEqual(service_auth.body_digest(body), v["body_sha256"])
                message = service_auth.canonical(v["method"], v["target"], v["timestamp"], v["nonce"], v["customer_id"],
                                                 v["client_app"], v["runner_id"], v["body_sha256"], v.get("scope"))
                self.assertEqual(message.decode("utf-8"), v["canonical"])
                self.assertEqual(service_auth.signature(doc["key"].encode(), message), v["signature"])


class EngineAuthTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(guarded_app(router))

    def test_a_signed_request_reaches_the_route_with_its_identity(self):
        response = post(self.client, customer="CU-1", client_app="REACT_APP", runner="r1")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"customer": "CU-1", "client_app": "REACT_APP", "runner": "r1", "scope": "",
                                           "signed": True})

    def test_a_signed_get_with_a_query_reaches_the_route(self):
        target = "/echo?a=1&b=x%20y"
        response = self.client.get(target, headers=signed_headers("GET", target, customer="CU-1"))
        self.assertEqual((response.status_code, response.json()["customer"]), (200, "CU-1"))

    def test_an_unsigned_request_is_refused(self):
        response = self.client.post("/echo", json={"q": 1}, headers={"X-Customer-Id": "CU-1"})
        self.assertEqual((response.status_code, response.json()), (401, {"code": "SERVICE_UNAUTHORIZED"}))

    def test_a_request_signed_with_another_key_is_refused(self):
        self.assertEqual(post(self.client, key="another-key-" + "0" * 40, customer="CU-1").status_code, 401)

    def test_a_tampered_path_query_body_or_identity_is_refused(self):
        body = b'{"q":1}'
        headers = signed_headers("POST", "/echo", body, customer="CU-1", client_app="REACT_APP", runner="r1")
        cases = {
            "path": ("/echo/", body, {}),
            "query": ("/echo?x=1", body, {}),
            "body": ("/echo", b'{"q":2}', {}),
            "customer": ("/echo", body, {"X-Customer-Id": "CU-2"}),
            "client app": ("/echo", body, {"X-Client-App": "ADMIN_PANEL"}),
            "runner": ("/echo", body, {"X-Runner-Id": "r2"}),
            "scope": ("/echo", body, {"X-Service-Scope": "admin"}),
        }
        for name, (path, sent, changed) in cases.items():
            with self.subTest(name):
                response = self.client.post(path, content=sent, headers={**headers, **changed})
                self.assertEqual(response.status_code, 401)

    def test_a_dropped_identity_header_is_refused(self):
        headers = signed_headers("POST", "/echo", b"{}", customer="CU-1")
        del headers["X-Customer-Id"]
        self.assertEqual(self.client.post("/echo", content=b"{}", headers=headers).status_code, 401)

    def test_a_stale_or_future_time_is_refused_and_the_edge_of_the_window_is_not(self):
        now = 1_800_000_000
        client = TestClient(guarded_app(router, clock=lambda: now))
        for skew, status in ((-301, 401), (301, 401), (-300, 200), (300, 200)):
            with self.subTest(skew=skew):
                self.assertEqual(post(client, customer="CU-1", timestamp=str(now + skew)).status_code, status)

    def test_a_replayed_nonce_is_refused(self):
        headers = signed_headers("POST", "/echo", b"{}", customer="CU-1")
        self.assertEqual(self.client.post("/echo", content=b"{}", headers=headers).status_code, 200)
        self.assertEqual(self.client.post("/echo", content=b"{}", headers=headers).status_code, 401)

    def test_a_nonce_is_remembered_until_its_time_has_left_the_window(self):
        now = [1_800_000_000.0]
        client = TestClient(guarded_app(router, clock=lambda: now[0]))
        headers = signed_headers("POST", "/echo", b"{}", customer="CU-1", timestamp=str(int(now[0])))
        self.assertEqual(client.post("/echo", content=b"{}", headers=headers).status_code, 200)
        now[0] += service_auth.SKEW_SEC
        self.assertEqual(client.post("/echo", content=b"{}", headers=headers).status_code, 401)
        now[0] += 1
        self.assertEqual(client.post("/echo", content=b"{}", headers=headers).status_code, 401)

    def test_a_full_nonce_store_refuses_rather_than_forget(self):
        store = service_auth.NonceStore(capacity=2)
        self.assertTrue(store.first_use("a" * 32, int(time.time())))
        self.assertTrue(store.first_use("b" * 32, int(time.time())))
        self.assertFalse(store.first_use("c" * 32, int(time.time())))

    def test_malformed_signature_headers_are_refused(self):
        good = signed_headers("POST", "/echo", b"{}", customer="CU-1")
        cases = {
            "short nonce": {"X-Service-Nonce": "abc"},
            "upper-case nonce": {"X-Service-Nonce": good["X-Service-Nonce"].upper()},
            "no version": {"X-Service-Signature": good["X-Service-Signature"][3:]},
            "other version": {"X-Service-Signature": "v2=" + good["X-Service-Signature"][3:]},
            "time not a number": {"X-Service-Timestamp": "soon"},
        }
        for name, changed in cases.items():
            with self.subTest(name):
                response = self.client.post("/echo", content=b"{}", headers={**good, **changed})
                self.assertEqual(response.status_code, 401)
        partial = dict(good)
        del partial["X-Service-Signature"]
        self.assertEqual(self.client.post("/echo", content=b"{}", headers=partial).status_code, 401)

    def test_a_repeated_identity_header_is_refused(self):
        headers = signed_headers("POST", "/echo", b"{}", customer="CU-1")
        raw = [(k.encode(), v.encode()) for k, v in headers.items()] + [(b"x-customer-id", b"CU-2")]
        response = self.client.post("/echo", content=b"{}", headers=raw)
        self.assertEqual(response.status_code, 401)

    def test_health_and_metrics_need_no_signature(self):
        self.assertEqual(self.client.get("/health").status_code, 200)
        self.assertEqual(self.client.get("/metrics").status_code, 200)

    def test_an_unknown_path_is_refused_before_it_is_routed(self):
        self.assertEqual(self.client.get("/docs").status_code, 401)

    def test_the_refusal_never_echoes_the_signature(self):
        headers = signed_headers("POST", "/echo", b"{}", customer="CU-1", key="another-key-" + "0" * 40)
        response = self.client.post("/echo", content=b"{}", headers=headers)
        self.assertNotIn(headers["X-Service-Signature"][3:], response.text)


class CustomerBindingTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(guarded_app(router))

    def test_a_body_customer_id_must_be_the_signed_customer(self):
        body = json.dumps({"customer_id": "CU-2"}).encode()
        response = post(self.client, body=body, customer="CU-1")
        self.assertEqual((response.status_code, response.json()), (403, {"code": "SERVICE_CUSTOMER_MISMATCH"}))
        self.assertEqual(post(self.client, body=json.dumps({"customer_id": "CU-1"}).encode(), customer="CU-1").status_code, 200)

    def test_a_body_customer_id_without_a_signed_customer_is_refused(self):
        response = post(self.client, body=json.dumps({"customer_id": "CU-1"}).encode())
        self.assertEqual(response.status_code, 403)

    def test_a_null_body_customer_id_needs_no_customer(self):
        self.assertEqual(post(self.client, body=json.dumps({"customer_id": None}).encode()).status_code, 200)

    def test_a_non_string_body_customer_id_is_refused(self):
        self.assertEqual(post(self.client, body=json.dumps({"customer_id": 7}).encode(), customer="7").status_code, 403)

    def test_every_query_customer_id_must_be_the_signed_customer(self):
        for target, status in (("/echo?customer_id=CU-1", 200), ("/echo?customer_id=CU-2", 403),
                               ("/echo?customer_id=CU-1&customer_id=CU-2", 403)):
            with self.subTest(target):
                response = self.client.get(target, headers=signed_headers("GET", target, customer="CU-1"))
                self.assertEqual(response.status_code, status)

    def test_a_query_customer_id_without_a_signed_customer_is_refused(self):
        target = "/echo?customer_id=CU-1"
        self.assertEqual(self.client.get(target, headers=signed_headers("GET", target)).status_code, 403)

    def test_the_signing_client_sends_the_customer_it_names(self):
        response = signed_client(guarded_app(router)).post("/echo", json={"customer_id": "CU-1"})
        self.assertEqual((response.status_code, response.json()["customer"]), (200, "CU-1"))


class ModesTest(unittest.TestCase):
    def test_report_mode_lets_an_unsigned_request_through_counts_it_and_warns_once_a_minute(self):
        now = [1_800_000_000.0]
        client = TestClient(guarded_app(router, mode=service_auth.REPORT, clock=lambda: now[0]))
        with patch.object(service_auth, "count") as counted, self.assertLogs("service_auth", "WARNING") as logs:
            first = client.post("/echo", json={"customer_id": "CU-1"})
            client.post("/echo", json={"customer_id": "CU-1"})
            now[0] += 61
            client.post("/echo", json={"customer_id": "CU-1"})
        self.assertEqual((first.status_code, first.json()["customer"], first.json()["signed"]), (200, "CU-1", False))
        unsigned = [c for c in counted.call_args_list if c.args[0] == "service_auth_unsigned_total"]
        self.assertEqual(len(unsigned), 3)
        self.assertEqual(unsigned[0].kwargs, {"operation": "/echo"})
        self.assertEqual(len([line for line in logs.output if "unsigned" in line]), 2)
        self.assertFalse(any("CU-1" in line for line in logs.output))

    def test_report_mode_takes_the_header_customer_over_the_body_and_still_binds_them(self):
        client = TestClient(guarded_app(router, mode=service_auth.REPORT))
        response = client.post("/echo", json={"customer_id": "CU-2"}, headers={"X-Customer-Id": "CU-1"})
        self.assertEqual(response.status_code, 403)

    def test_report_mode_still_refuses_a_bad_signature(self):
        client = TestClient(guarded_app(router, mode=service_auth.REPORT))
        self.assertEqual(post(client, key="another-key-" + "0" * 40, customer="CU-1").status_code, 401)
        self.assertEqual(post(client, customer="CU-1").status_code, 200)

    def test_production_without_a_key_refuses_everything_but_health_and_logs_an_error(self):
        with self.assertLogs("service_auth", "ERROR"):
            client = TestClient(guarded_app(router, key=None, production=True))
        response = client.post("/echo", json={}, headers={"X-Customer-Id": "CU-1"})
        self.assertEqual((response.status_code, response.json()), (503, {"code": "SERVICE_AUTH_NOT_CONFIGURED"}))
        self.assertEqual(client.get("/health").status_code, 200)

    def test_development_without_a_key_trusts_the_headers_and_warns_at_startup(self):
        with self.assertLogs("service_auth", "WARNING"):
            client = TestClient(guarded_app(router, key=None, production=False))
        by_header = client.post("/echo", json={}, headers={"X-Customer-Id": "CU-1"})
        by_body = client.post("/echo", json={"customer_id": "CU-3"})
        self.assertEqual((by_header.json()["customer"], by_header.json()["signed"]), ("CU-1", False))
        self.assertEqual(by_body.json()["customer"], "CU-3")

    def test_the_settings_come_from_the_environment(self):
        key = "k" * service_auth.MIN_KEY_LENGTH
        self.assertEqual(service_auth.settings_from_env({"ENGINE_SERVICE_KEY": key}),
                         service_auth.Settings(key.encode(), service_auth.ENFORCE, False))
        self.assertEqual(service_auth.settings_from_env({"ENGINE_SERVICE_AUTH": "Report", "APP_ENV": "production"}),
                         service_auth.Settings(None, service_auth.REPORT, True))
        self.assertEqual(service_auth.settings_from_env({"ENGINE_SERVICE_AUTH": "off"}).mode, service_auth.ENFORCE)
        with self.assertLogs("service_auth", "ERROR"):
            self.assertIsNone(service_auth.settings_from_env({"ENGINE_SERVICE_KEY": "short"}).key)
        self.assertNotIn(key, repr(service_auth.settings_from_env({"ENGINE_SERVICE_KEY": key})))


class WebSocketTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(guarded_app(router))

    def test_a_signed_handshake_is_accepted_with_its_identity(self):
        with self.client.websocket_connect("/ws", headers=signed_headers("GET", "/ws", customer="CU-1")) as socket:
            self.assertEqual(socket.receive_json()["customer"], "CU-1")

    def test_an_unsigned_or_replayed_handshake_is_refused(self):
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect("/ws", headers={"X-Customer-Id": "CU-1"}):
                pass
        headers = signed_headers("GET", "/ws", customer="CU-1")
        with self.client.websocket_connect("/ws", headers=headers) as socket:
            socket.receive_json()
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect("/ws", headers=headers):
                pass


_PROBE = """
import json, sys
sys.path.insert(0, "hosts/cloud")
import app
from fastapi.testclient import TestClient
client = TestClient(app.app)
runs = client.get("/runs/run_x")
print(json.dumps({"runs": [runs.status_code, runs.json().get("code")], "health": client.get("/health").status_code}))
"""


def _probe_app(**env) -> dict:
    """The deployed app's answers, imported in a child so its logging and
    observability setup stay out of this process."""
    dropped = ("ENGINE_SERVICE_KEY", "ENGINE_SERVICE_AUTH", "DATABASE_URL")
    child_env = {k: v for k, v in os.environ.items() if k not in dropped}
    child_env.update(env)
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out = subprocess.run([sys.executable, "-B", "-c", _PROBE], cwd=root, env=child_env, capture_output=True, text=True,
                         timeout=300)
    if out.returncode != 0:
        raise AssertionError(out.stderr[-2000:])
    return json.loads(out.stdout.strip().splitlines()[-1])


class AppWiringTest(unittest.TestCase):
    def test_the_deployed_app_refuses_an_unsigned_request_and_still_answers_health(self):
        self.assertEqual(_probe_app(APP_ENV="development", ENGINE_SERVICE_KEY="k" * 40),
                         {"runs": [401, "SERVICE_UNAUTHORIZED"], "health": 200})

    def test_a_production_app_without_a_key_answers_503(self):
        self.assertEqual(_probe_app(APP_ENV="production"),
                         {"runs": [503, "SERVICE_AUTH_NOT_CONFIGURED"], "health": 200})


class RequireTest(unittest.TestCase):
    def test_the_route_helpers_read_the_signed_identity(self):
        from fastapi import HTTPException

        from tests.service_auth_support import signed_request

        request = signed_request("CU-1", runner_id="r1")
        self.assertEqual(service_auth.require_customer(request), "CU-1")
        self.assertEqual(service_auth.require_customer(request, "CU-1"), "CU-1")
        self.assertIsNone(service_auth.claimed_customer(request, None))
        self.assertEqual(service_auth.require_runner(request, "r1"), "r1")
        for call in (lambda: service_auth.require_customer(request, "CU-2"),
                     lambda: service_auth.require_customer(signed_request()),
                     lambda: service_auth.claimed_customer(request, "CU-2"),
                     lambda: service_auth.require_runner(request, "r2"),
                     lambda: service_auth.require_runner(signed_request("CU-1")),
                     lambda: service_auth.require_admin(request)):
            with self.assertRaises(HTTPException) as refused:
                call()
            self.assertEqual(refused.exception.status_code, 403)
        service_auth.require_admin(signed_request(scope="admin"))

    def test_a_route_behind_no_check_has_no_identity(self):
        from fastapi import HTTPException
        from starlette.requests import Request as StarletteRequest

        bare = StarletteRequest({"type": "http", "method": "GET", "path": "/", "headers": [], "query_string": b""})
        with self.assertRaises(HTTPException):
            service_auth.require_customer(bare)


if __name__ == "__main__":
    unittest.main()
