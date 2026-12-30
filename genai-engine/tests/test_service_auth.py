"""The service identity on the proxy-to-engine hop (UA-679): every route but
/health and /metrics needs a fresh, unreplayed HMAC over the request, and a
customer_id the body or query names must be the signed one. The canonical
form is pinned by tests/fixtures/service_auth_vectors.json, which the proxy's
EngineServiceAuthTest checks too.

Run with `python -m unittest tests.test_service_auth`.
"""
import datetime
import json
import os
import secrets
import subprocess
import sys
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import APIRouter, Depends, FastAPI, Request, WebSocket
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import service_auth
from routes import vector_deletions
from tests import service_auth_support
from tests.service_auth_support import guarded_app, signed_client, signed_headers, signed_request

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


@router.get("/stream")
async def stream(request: Request):
    from fastapi.responses import StreamingResponse

    async def chunks():
        for n in range(3):
            if await request.is_disconnected():
                return
            yield f"{n};"

    return StreamingResponse(chunks(), media_type="text/plain")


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

    def test_a_streamed_reply_still_polls_for_the_client_going_away(self):
        response = self.client.get("/stream", headers=signed_headers("GET", "/stream", customer="CU-1"))
        self.assertEqual((response.status_code, response.text), (200, "0;1;2;"))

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
        self.assertEqual(len([line for line in logs.output if line.startswith("WARNING") and "unsigned" in line]), 2)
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

    def test_an_engine_without_a_key_refuses_everything_but_health_in_every_environment(self):
        for production, mode in ((False, service_auth.ENFORCE), (False, service_auth.REPORT), (True, service_auth.ENFORCE)):
            with self.subTest(production=production, mode=mode):
                with self.assertLogs("service_auth", "ERROR"):
                    client = TestClient(guarded_app(router, key=None, mode=mode, production=production))
                response = client.post("/echo", json={}, headers={"X-Customer-Id": "CU-1"})
                self.assertEqual((response.status_code, response.json()), (503, {"code": "SERVICE_AUTH_NOT_CONFIGURED"}))
                self.assertEqual(client.get("/health").status_code, 200)

    def test_off_outside_production_trusts_the_headers_and_warns_at_startup(self):
        with self.assertLogs("service_auth", "WARNING"):
            client = TestClient(guarded_app(router, key=None, mode=service_auth.OFF, production=False))
        by_header = client.post("/echo", json={}, headers={"X-Customer-Id": "CU-1"})
        by_body = client.post("/echo", json={"customer_id": "CU-3"})
        self.assertEqual((by_header.json()["customer"], by_header.json()["signed"]), ("CU-1", False))
        self.assertEqual(by_body.json()["customer"], "CU-3")

    def test_off_in_production_refuses_everything_and_logs_an_error(self):
        with self.assertLogs("service_auth", "ERROR"):
            client = TestClient(guarded_app(router, mode=service_auth.OFF, production=True))
        response = client.post("/echo", json={}, headers=signed_headers("POST", "/echo", b"{}", customer="CU-1"))
        self.assertEqual((response.status_code, response.json()["code"]), (503, "SERVICE_AUTH_NOT_CONFIGURED"))

    def test_the_settings_come_from_the_environment(self):
        key = "k" * service_auth.MIN_KEY_LENGTH
        self.assertEqual(service_auth.settings_from_env({"ENGINE_SERVICE_KEY": key}),
                         service_auth.Settings(key.encode(), service_auth.ENFORCE, False))
        self.assertEqual(service_auth.settings_from_env({"ENGINE_SERVICE_AUTH": "Report", "APP_ENV": "production"}),
                         service_auth.Settings(None, service_auth.REPORT, True))
        self.assertEqual(service_auth.settings_from_env({"ENGINE_SERVICE_AUTH": "Off"}).mode, service_auth.OFF)
        self.assertEqual(service_auth.settings_from_env({"ENGINE_SERVICE_AUTH": "none"}).mode, service_auth.ENFORCE)
        self.assertEqual(service_auth.settings_from_env({"ENGINE_MAX_BODY_BYTES": "1024"}).max_body, 1024)
        self.assertEqual(service_auth.settings_from_env({}).max_body, service_auth.DEFAULT_MAX_BODY)
        with self.assertLogs("service_auth", "ERROR"):
            self.assertIsNone(service_auth.settings_from_env({"ENGINE_SERVICE_KEY": "short"}).key)
        self.assertNotIn(key, repr(service_auth.settings_from_env({"ENGINE_SERVICE_KEY": key})))


class _Body:
    """An ASGI receive that serves the body in chunks and counts the reads."""

    def __init__(self, *chunks: bytes):
        self.chunks = list(chunks)
        self.reads = 0

    async def __call__(self):
        self.reads += 1
        if not self.chunks:
            return {"type": "http.disconnect"}
        chunk = self.chunks.pop(0)
        return {"type": "http.request", "body": chunk, "more_body": bool(self.chunks)}


def _call(app, path, headers, receive):
    """Runs one request through the app and returns (status, headers, body)."""
    import asyncio

    sent = []

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "method": "POST", "path": path, "raw_path": path.encode(), "query_string": b"",
             "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()], "app": app}
    asyncio.run(app(scope, receive, send))
    start = next(m for m in sent if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return start["status"], dict((k.decode(), v.decode()) for k, v in start["headers"]), body


class EarlyRefusalTest(unittest.TestCase):
    """The cheap checks run before any of the body is read, and the body is capped."""

    def _middleware(self, max_body=1024, clock=time.time):
        async def app(scope, receive, send):
            await receive()
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok"})

        settings = service_auth.Settings(key=service_auth_support.TEST_KEY.encode(), mode=service_auth.ENFORCE,
                                         production=True, max_body=max_body)
        return service_auth.ServiceAuthMiddleware(app, settings, clock=clock)

    def test_an_unsigned_or_malformed_or_stale_request_is_refused_before_its_body_is_read(self):
        good = signed_headers("POST", "/echo", b"x")
        cases = {
            "unsigned": {},
            "malformed nonce": {**good, "X-Service-Nonce": "zz"},
            "malformed signature": {**good, "X-Service-Signature": "v1=nothex"},
            "stale": signed_headers("POST", "/echo", b"x", timestamp=str(int(time.time()) - 400)),
            "partial": {k: v for k, v in good.items() if k != "X-Service-Signature"},
        }
        for name, headers in cases.items():
            with self.subTest(name):
                body = _Body(b"x" * 10)
                status, response_headers, _ = _call(self._middleware(), "/echo", headers, body)
                self.assertEqual((status, body.reads), (401, 0))
                self.assertEqual(response_headers["x-service-auth-refused"], "SERVICE_UNAUTHORIZED")

    def test_a_declared_length_over_the_cap_is_refused_unread(self):
        body = _Body(b"x" * 2000)
        headers = {**signed_headers("POST", "/echo", b"x" * 2000), "Content-Length": "2000"}
        status, response_headers, payload = _call(self._middleware(max_body=1024), "/echo", headers, body)
        self.assertEqual((status, body.reads, json.loads(payload)), (413, 0, {"code": "SERVICE_BODY_TOO_LARGE"}))

    def test_a_streamed_body_over_the_cap_is_refused_once_it_passes_it(self):
        body = _Body(b"x" * 600, b"x" * 600, b"x" * 600)
        headers = signed_headers("POST", "/echo", b"x" * 1800)
        status, _, payload = _call(self._middleware(max_body=1024), "/echo", headers, body)
        self.assertEqual((status, json.loads(payload)["code"]), (413, "SERVICE_BODY_TOO_LARGE"))
        self.assertEqual(body.reads, 2)

    def test_a_body_at_the_cap_goes_through(self):
        payload = b"x" * 1024
        status, _, _ = _call(self._middleware(max_body=1024), "/echo", signed_headers("POST", "/echo", payload),
                             _Body(payload[:500], payload[500:]))
        self.assertEqual(status, 200)

    def test_every_refusal_names_its_code_in_a_header(self):
        client = TestClient(guarded_app(router, key=None, production=True))
        response = client.post("/echo", json={})
        self.assertEqual(response.headers["x-service-auth-refused"], "SERVICE_AUTH_NOT_CONFIGURED")


class ReportReminderTest(unittest.TestCase):
    def test_report_mode_logs_an_error_every_ten_minutes(self):
        now = [1_800_000_000.0]
        client = TestClient(guarded_app(router, mode=service_auth.REPORT, clock=lambda: now[0]))
        with self.assertLogs("service_auth", "ERROR") as logs:
            client.get("/health")
            client.get("/health")
            now[0] += 599
            client.get("/health")
            now[0] += 2
            client.get("/health")
        reminders = [line for line in logs.output if "report" in line and line.startswith("ERROR")]
        self.assertEqual(len(reminders), 2)


def _utc(*parts) -> float:
    return datetime.datetime(*parts, tzinfo=datetime.timezone.utc).timestamp()


class ReportDeadlineTest(unittest.TestCase):
    """Report mode ends by itself at ENGINE_SERVICE_AUTH_REPORT_UNTIL, and a gauge says while it is on."""

    def test_report_mode_lets_unsigned_requests_through_until_its_deadline_and_then_enforces(self):
        now = [1_800_000_000.0]
        client = TestClient(guarded_app(router, mode=service_auth.REPORT, report_until=now[0] + 100,
                                        clock=lambda: now[0]))
        before = client.post("/echo", json={"customer_id": "CU-1"})
        now[0] += 100
        with self.assertLogs("service_auth", "WARNING") as logs:
            after = client.post("/echo", json={"customer_id": "CU-1"})
            client.post("/echo", json={"customer_id": "CU-1"})
            now[0] += 601
            client.get("/health")
        signed = post(client, customer="CU-1", timestamp=str(int(now[0])))
        self.assertEqual((before.status_code, after.status_code, signed.status_code), (200, 401, 200))
        self.assertEqual(len([line for line in logs.output if "report mode ended" in line]), 1)
        self.assertFalse(any(line.startswith("ERROR") and "are accepted" in line for line in logs.output))

    def test_report_mode_without_a_deadline_enforces_and_says_so(self):
        app = FastAPI()
        with self.assertLogs("service_auth", "ERROR") as logs:
            service_auth.install(app, service_auth.Settings(service_auth_support.TEST_KEY.encode(),
                                                            service_auth.REPORT, False))
        app.include_router(router)
        response = TestClient(app).post("/echo", json={"customer_id": "CU-1"})
        self.assertEqual(response.status_code, 401)
        self.assertTrue(any(service_auth.REPORT_UNTIL_ENV in line for line in logs.output))

    def test_the_deadline_comes_from_the_environment(self):
        now = _utc(2026, 12, 25, 12)
        report = {"ENGINE_SERVICE_AUTH": "report"}

        def until(value):
            return service_auth.settings_from_env({**report, service_auth.REPORT_UNTIL_ENV: value}, now=now).report_until

        self.assertEqual(until("2026-12-27"), _utc(2026, 12, 27))
        for value in ("2026-12-25T14:00:00Z", "2026-12-25T15:00:00+01:00", "2026-12-25T14:00:00"):
            with self.subTest(value=value):
                self.assertEqual(until(value), now + 7200)
        for value in ("soon", "2027-01-02T12:00:01Z", "1798200000"):
            with self.subTest(value=value), self.assertLogs("service_auth", "ERROR"):
                self.assertIsNone(until(value))
        self.assertIsNone(service_auth.settings_from_env({service_auth.REPORT_UNTIL_ENV: "2026-12-27"},
                                                         now=now).report_until)

    def test_a_gauge_reads_one_while_report_mode_is_on(self):
        now = [1_800_000_000.0]
        with patch.object(service_auth, "gauge") as registered:
            guarded_app(router, mode=service_auth.REPORT, report_until=now[0] + 100, clock=lambda: now[0])
        name, read = registered.call_args.args
        on = read()
        now[0] += 100
        self.assertEqual((name, on, read()), ("service_auth_report_mode", 1.0, 0.0))
        with patch.object(service_auth, "gauge") as registered:
            guarded_app(router, clock=lambda: now[0])
        self.assertEqual(registered.call_args.args[1](), 0.0)


class PreviousKeyTest(unittest.TestCase):
    """ENGINE_SERVICE_KEY_PREVIOUS verifies signatures, until its deadline, while a rotated key rolls out."""

    PREVIOUS = secrets.token_hex(32)

    def test_a_request_signed_with_the_previous_key_passes_until_its_deadline(self):
        now = [float(int(time.time()))]
        client = TestClient(guarded_app(router, previous_key=self.PREVIOUS, previous_until=now[0] + 100,
                                        clock=lambda: now[0]))

        def sent(key):
            return post(client, key=key, customer="CU-1", timestamp=str(int(now[0]))).status_code

        before = [sent(self.PREVIOUS), sent(service_auth_support.TEST_KEY), sent(secrets.token_hex(32))]
        now[0] += 100
        after = [sent(self.PREVIOUS), sent(service_auth_support.TEST_KEY)]
        self.assertEqual((before, after), ([200, 200, 401], [401, 200]))

    def test_the_previous_key_needs_a_deadline(self):
        client = TestClient(guarded_app(router, previous_key=self.PREVIOUS))
        self.assertEqual(post(client, key=self.PREVIOUS, customer="CU-1").status_code, 401)

    def test_the_previous_key_comes_from_the_environment(self):
        now = _utc(2026, 12, 25, 12)
        key, previous = "k" * 40, "p" * 40
        env = {"ENGINE_SERVICE_KEY": key, service_auth.PREVIOUS_KEY_ENV: previous,
               service_auth.PREVIOUS_UNTIL_ENV: "2026-12-25T14:00:00Z"}
        found = service_auth.settings_from_env(env, now=now)
        self.assertEqual((found.previous_key, found.previous_until), (previous.encode(), now + 7200))
        self.assertNotIn(previous, repr(found))
        cases = {
            "no deadline": {k: v for k, v in env.items() if k != service_auth.PREVIOUS_UNTIL_ENV},
            "short": {**env, service_auth.PREVIOUS_KEY_ENV: "short"},
            "far": {**env, service_auth.PREVIOUS_UNTIL_ENV: "2027-01-03"},
        }
        for name, case in cases.items():
            with self.subTest(name), self.assertLogs("service_auth", "ERROR"):
                self.assertIsNone(service_auth.settings_from_env(case, now=now).previous_key)
        same = service_auth.settings_from_env({**env, service_auth.PREVIOUS_KEY_ENV: key}, now=now)
        self.assertIsNone(same.previous_key)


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


class RunScopingTest(unittest.TestCase):
    """/runs/{id}/* serve a run only to the customer its workflow input names."""

    def setUp(self):
        import routes.runs as runs_route

        self.runs_route = runs_route
        self.client = signed_client(guarded_app(runs_route.router))
        status = SimpleNamespace(status="PENDING", created_at=1, updated_at=2, error=None)
        for p in (patch.object(runs_route.durable_runtime, "is_ready", lambda: True),
                  patch.object(runs_route, "_owner", AsyncMock(return_value="CU-1")),
                  patch.object(runs_route, "_status", AsyncMock(return_value=status)),
                  patch.object(runs_route.run_events, "latest_seq", AsyncMock(return_value=3))):
            p.start()
            self.addCleanup(p.stop)

    def test_another_customers_run_is_not_found_on_every_route(self):
        with patch("dbos.DBOS.send_async", AsyncMock()) as send, \
                patch("dbos.DBOS.cancel_workflow_async", AsyncMock(), create=True) as cancel:
            for method, path in (("GET", "/runs/run_1"), ("GET", "/runs/run_1/stream"),
                                 ("POST", "/runs/run_1/resume"), ("POST", "/runs/run_1/cancel")):
                with self.subTest(path):
                    response = self.client.request(method, path, json={} if method == "POST" else None,
                                                   headers={"X-Customer-Id": "CU-2"})
                    self.assertEqual((response.status_code, response.json()), (404, {"detail": "run not found"}))
        send.assert_not_awaited()
        cancel.assert_not_awaited()

    def test_the_owner_reads_their_run(self):
        response = self.client.get("/runs/run_1", headers={"X-Customer-Id": "CU-1"})
        self.assertEqual((response.status_code, response.json()["last_seq"]), (200, 3))

    def test_a_run_route_without_a_signed_customer_is_refused(self):
        self.assertEqual(self.client.get("/runs/run_1").status_code, 403)

    def test_report_mode_serves_an_unsigned_caller_that_names_no_customer_as_before(self):
        client = TestClient(guarded_app(self.runs_route.router, mode=service_auth.REPORT))
        self.assertEqual(client.get("/runs/run_1").status_code, 200)
        self.assertEqual(client.get("/runs/run_1", headers={"X-Customer-Id": "CU-2"}).status_code, 404)

    def test_the_platform_wide_listing_and_the_raw_events_are_gone(self):
        self.assertEqual(self.client.get("/runs", headers={"X-Customer-Id": "CU-1"}).status_code, 405)
        self.assertEqual(self.client.get("/runs/run_1/events", headers={"X-Customer-Id": "CU-1"}).status_code, 404)

    def test_a_run_is_started_only_for_the_signed_customer_and_under_an_id_it_may_choose(self):
        body = {"customer_id": "CU-1", "client": "web", "data_type": "text", "raw_data": {"query_data": "hi"},
                "llm_provider": "openai", "llm_model": "m"}
        with patch.object(self.runs_route.runs_module, "start_run", AsyncMock()) as start:
            mismatch = self.client.post("/runs", json=body, headers={"X-Customer-Id": "CU-2"})
            unique = "0123456789abcdef" * 2
            for run_id in (f"test_CU-2_{unique}", f"test_CU-1_2_{unique}", f"eng_CU-1_{unique}", "test_CU-1_abc", "run_abc", f"run_CU-1_{unique}"):
                refused = self.client.post("/runs", json={**body, "run_id": run_id})
                self.assertEqual((refused.status_code, refused.json()), (400, {"detail": {"code": "RUN_ID_NOT_ALLOWED"}}), run_id)
            start.assert_not_awaited()
            for run_id in (f"test_CU-1_{unique}", f"run_{unique}"):
                mine = self.client.post("/runs", json={**body, "run_id": run_id})
                self.assertEqual((mine.status_code, mine.json()), (200, {"run_id": run_id}))
            named = self.client.post("/runs", json=body).json()["run_id"]
        self.assertEqual(mismatch.status_code, 403)
        self.assertEqual([c.args[0] for c in start.await_args_list], [f"test_CU-1_{unique}", f"run_{unique}", named])
        self.assertRegex(named, "^run_[0-9a-f]{32}$", "a proxy that gives no id gets the run's from the engine")
        self.assertEqual({c.args[1]["customer_id"] for c in start.await_args_list}, {"CU-1"})

    def test_a_start_that_is_asked_for_again_names_the_run_it_started_and_any_other_that_has_the_id_none(self):
        body = {"customer_id": "CU-1", "client": "web", "data_type": "text", "raw_data": {"query_data": "hi"},
                "llm_provider": "openai", "llm_model": "m", "run_id": "run_" + "a" * 32}
        taken = [self.runs_route.runs_module.RunIdTaken(body["run_id"], withdrawn) for withdrawn in (False, True, False)]
        owners = AsyncMock(side_effect=["CU-1", "CU-2"])
        with patch.object(self.runs_route.runs_module, "start_run", AsyncMock(side_effect=taken)), patch.object(self.runs_route, "_owner", owners):
            again, withdrawn, anothers = (self.client.post("/runs", json=body, headers={"X-Customer-Id": "CU-1"}) for _ in taken)
        self.assertEqual((again.status_code, again.json()), (200, {"run_id": body["run_id"]}))
        for refused in (withdrawn, anothers):
            self.assertEqual((refused.status_code, refused.json()), (409, {"detail": {"code": "GENERATION_RUN_ID_TAKEN"}}))


class RunOwnerTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_owner_is_the_customer_the_workflow_input_names_and_is_remembered(self):
        import routes.runs as runs_route

        runs_route._owners.clear()
        found = [SimpleNamespace(input={"args": ("run_7", {"customer_id": "CU-7"}), "kwargs": {}})]
        with patch("dbos.DBOS.list_workflows_async", AsyncMock(return_value=found)) as listed:
            self.assertEqual(await runs_route._owner("run_7"), "CU-7")
            self.assertEqual(await runs_route._owner("run_7"), "CU-7")
        self.assertEqual(listed.await_count, 1)
        self.assertEqual(listed.await_args.kwargs["workflow_ids"], ["run_7"])

    async def test_an_unknown_run_or_one_without_a_customer_has_no_owner(self):
        import routes.runs as runs_route

        runs_route._owners.clear()
        with patch("dbos.DBOS.list_workflows_async", AsyncMock(return_value=[])):
            self.assertIsNone(await runs_route._owner("run_8"))
        with patch("dbos.DBOS.list_workflows_async",
                   AsyncMock(return_value=[SimpleNamespace(input={"args": ("run_9", {}), "kwargs": {}})])):
            self.assertIsNone(await runs_route._owner("run_9"))
        with patch("dbos.DBOS.list_workflows_async", AsyncMock(side_effect=RuntimeError("db down"))):
            self.assertIsNone(await runs_route._owner("run_10"))

    async def test_a_run_the_previous_release_pickled_has_no_owner_and_is_not_found(self):
        import routes.runs as runs_route

        runs_route._owners.clear()
        for stored in ("gASVKAAAAAAAAAB9lC4=", b"\x80\x04}\x94.", {"args": "gASV", "kwargs": "gASV"},
                       {"args": ("run_11", "gASV"), "kwargs": {}}, None):
            with self.subTest(stored=stored), \
                    patch("dbos.DBOS.list_workflows_async", AsyncMock(return_value=[SimpleNamespace(input=stored)])):
                self.assertIsNone(await runs_route._owner("run_11"))


class CodingScopingTest(unittest.TestCase):
    def setUp(self):
        from routes.coding import router

        self.client = signed_client(guarded_app(router), mirror_identity=False)
        p = patch("durable_runtime.is_ready", return_value=True)
        p.start()
        self.addCleanup(p.stop)

    def test_a_runner_or_customer_the_body_names_must_be_the_signed_ones(self):
        import coding_jobs

        body = {"customer_id": "CU-1", "runner_id": "r1"}
        with patch.object(coding_jobs, "register_runner", AsyncMock(return_value={})) as register:
            other_runner = self.client.post("/coding/runners/register", json=body,
                                            headers={"X-Customer-Id": "CU-1", "X-Runner-Id": "r2"})
            no_runner = self.client.post("/coding/runners/register", json=body, headers={"X-Customer-Id": "CU-1"})
            other_customer = self.client.post("/coding/runners/register", json=body,
                                              headers={"X-Customer-Id": "CU-2", "X-Runner-Id": "r1"})
            signed = self.client.post("/coding/runners/register", json=body,
                                      headers={"X-Customer-Id": "CU-1", "X-Runner-Id": "r1"})
        self.assertEqual([r.status_code for r in (other_runner, no_runner, other_customer, signed)], [403, 403, 403, 200])
        self.assertEqual(register.await_args.args[:2], ("CU-1", "r1"))

    def test_a_query_runner_must_be_the_signed_one(self):
        import coding_jobs

        with patch.object(coding_jobs, "is_registered", AsyncMock(return_value=True)), \
                patch.object(coding_jobs, "wait_for_job", AsyncMock(return_value=None)):
            refused = self.client.get("/coding/runners/next-job", params={"customer_id": "CU-1", "runner_id": "r2", "wait": 0},
                                      headers={"X-Customer-Id": "CU-1", "X-Runner-Id": "r1"})
            taken = self.client.get("/coding/runners/next-job", params={"customer_id": "CU-1", "runner_id": "r1", "wait": 0},
                                    headers={"X-Customer-Id": "CU-1", "X-Runner-Id": "r1"})
        self.assertEqual((refused.status_code, taken.status_code), (403, 204))


class NestedCustomerTest(unittest.TestCase):
    def test_a_vendor_entry_for_another_customer_is_refused(self):
        import routes.probe_models as probe_models

        client = signed_client(guarded_app(probe_models.router))
        with patch.object(probe_models, "resolve_api_key") as resolve:
            response = client.post("/probe-embedding-models", json={"vendors": [{"provider": "voyage", "customer_id": "CU-2"}]},
                                   headers={"X-Customer-Id": "CU-1"})
        self.assertEqual((response.status_code, response.json()), (403, {"detail": {"code": "SERVICE_CUSTOMER_MISMATCH"}}))
        resolve.assert_not_called()


class ReportModeNestedCustomerTest(unittest.TestCase):
    def test_report_mode_takes_an_unsigned_callers_vendor_customer_as_before(self):
        import routes.probe_models as probe_models

        client = TestClient(guarded_app(probe_models.router, mode=service_auth.REPORT))
        with patch.object(probe_models, "resolve_api_key", return_value=None) as resolve:
            response = client.post("/probe-embedding-models", json={"vendors": [{"provider": "voyage", "customer_id": "CU-2"}]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(resolve.call_args.args[1], "CU-2")


class VoiceInitTest(unittest.TestCase):
    def test_a_session_init_for_another_customer_is_refused_before_any_key_is_read(self):
        import routes.voice as voice_route
        import voice.session as session_module

        client = TestClient(guarded_app(voice_route.router))
        with patch.object(session_module, "resolve_api_key", return_value=None) as resolve:
            with client.websocket_connect("/voice", headers=signed_headers("GET", "/voice", customer="CU-1")) as socket:
                socket.send_text(json.dumps({"type": "session.init", "provider": "openai", "customer_id": "CU-2"}))
                refused = socket.receive_json()
            with client.websocket_connect("/voice", headers=signed_headers("GET", "/voice", customer="CU-1")) as socket:
                socket.send_text(json.dumps({"type": "session.init", "provider": "openai", "customer_id": "CU-1"}))
                own = socket.receive_json()
        self.assertEqual(refused["code"], "SERVICE_CUSTOMER_MISMATCH")
        self.assertEqual(resolve.call_args.args[:2], ("openai", "CU-1"))
        self.assertEqual(own["type"], "error")
        self.assertNotIn("code", own)

    def test_report_mode_takes_an_unsigned_session_init_as_before(self):
        import routes.voice as voice_route
        import voice.session as session_module

        client = TestClient(guarded_app(voice_route.router, mode=service_auth.REPORT))
        with patch.object(session_module, "resolve_api_key", return_value=None) as resolve:
            with client.websocket_connect("/voice") as socket:
                socket.send_text(json.dumps({"type": "session.init", "provider": "openai", "customer_id": "CU-1"}))
                socket.receive_json()
        self.assertEqual(resolve.call_args.args[:2], ("openai", "CU-1"))


class AttachmentKeyTest(unittest.TestCase):
    """UA-718: the engine reads an attachment only from the signed customer's own prefix."""

    def test_a_key_is_owned_only_under_the_customers_own_segment(self):
        from routes.attachment_keys import owned

        self.assertTrue(owned("CU-1", "customers/CU-1/attachments/abc"))
        for key in ("customers/CU-10/attachments/abc", "customers/CU-1", "customers/CU-1/", "x/customers/CU-1/a",
                    "customers/CU-1/../CU-2/attachments/abc", "customers/CU-1//abc", "customers/CU-1/./abc",
                    "customers/CU-2/attachments/abc", "", None, 7):
            with self.subTest(key=key):
                self.assertFalse(owned("CU-1", key))
        self.assertFalse(owned("", "customers//a"))
        self.assertFalse(owned("CU-1/attachments", "customers/CU-1/attachments/abc"))

    def _retrieve(self, raw_data, tool_results=()):
        import routes.retrieve as retrieve_route

        client = signed_client(guarded_app(retrieve_route.router))
        body = {"customer_id": "CU-1", "client": "web", "data_type": "text", "raw_data": raw_data,
                "llm_provider": "openai", "llm_model": "m", "stream": False, "agentic": False,
                "tool_results": list(tool_results)}
        with patch.object(retrieve_route, "_direct_graph", side_effect=AssertionError("graph must not run")) as graph:
            response = client.post("/retrieve", json=body)
        return response, graph

    def test_retrieve_refuses_another_customers_image_or_file_before_anything_runs(self):
        for raw_data in ({"query_data": "q", "images": [{"s3_key": "customers/CU-2/attachments/a", "media_type": "image/png"}]},
                         {"query_data": "q", "files": [{"s3_key": "customers/CU-2/attachments/b", "media_type": "application/pdf"}]}):
            with self.subTest(raw_data=raw_data):
                response, graph = self._retrieve(raw_data)
                self.assertEqual((response.status_code, response.json()),
                                 (403, {"detail": {"code": "GENERATION_ATTACHMENT_NOT_OWNED"}}))
                graph.assert_not_called()

    def test_retrieve_refuses_another_customers_tool_result_image(self):
        response, graph = self._retrieve({"query_data": "q"}, [{"tool_call_id": "t1", "content": "",
                                                                 "images": [{"s3_key": "customers/CU-2/shot.png"}]}])
        self.assertEqual(response.json(), {"detail": {"code": "GENERATION_TOOL_RESULT_IMAGE_NOT_OWNED"}})
        graph.assert_not_called()

    def test_a_run_with_another_customers_attachment_is_never_started(self):
        import routes.runs as runs_route

        client = signed_client(guarded_app(runs_route.router))
        body = {"customer_id": "CU-1", "client": "web", "data_type": "text", "llm_provider": "openai", "llm_model": "m",
                "raw_data": {"query_data": "q", "images": [{"s3_key": "customers/CU-2/attachments/a", "media_type": "image/png"}]}}
        with patch.object(runs_route.durable_runtime, "is_ready", lambda: True), \
                patch.object(runs_route.runs_module, "start_run", AsyncMock()) as start:
            refused = client.post("/runs", json=body)
            body["raw_data"]["images"][0]["s3_key"] = "customers/CU-1/attachments/a"
            mine = client.post("/runs", json=body)
        self.assertEqual(refused.status_code, 403)
        self.assertEqual(mine.status_code, 200)
        self.assertEqual(start.await_count, 1)

    def test_an_engine_turn_with_another_customers_attachment_is_refused(self):
        import routes.turns as turns_route

        client = signed_client(guarded_app(turns_route.router))
        prompt = {"prompt": "what is this?", "attachments": [
            {"attachmentId": "a1", "s3Key": "customers/CU-2/attachments/a1", "mediaType": "image/png"}]}
        tool_results = [{"toolCallId": "t1", "content": "", "images": [{"s3Key": "customers/CU-2/shot.png"}]}]
        with patch.object(turns_route, "_ready", return_value=True), \
                patch.object(turns_route, "_start", AsyncMock(side_effect=AssertionError("turn must not start"))):
            attached = client.post("/turns/generate-text-stream", json={"aiConfig": {"aiVendor": "OPENAI"}, "prompt": prompt},
                                   headers={"X-Customer-Id": "CU-1"})
            tooled = client.post("/turns/generate-text", json={"aiConfig": [{"aiVendor": "OPENAI"}], "prompt": {"prompt": "x"},
                                                               "toolResults": tool_results},
                                 headers={"X-Customer-Id": "CU-1"})
        self.assertEqual((attached.status_code, attached.json()), (403, {"code": "GENERATION_ATTACHMENT_NOT_OWNED"}))
        self.assertEqual((tooled.status_code, tooled.json()), (403, {"code": "GENERATION_TOOL_RESULT_IMAGE_NOT_OWNED"}))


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
                         timeout=900)
    if out.returncode != 0:
        raise AssertionError(out.stderr[-2000:])
    return json.loads(out.stdout.strip().splitlines()[-1])


class AppWiringTest(unittest.TestCase):
    def test_the_deployed_app_refuses_an_unsigned_request_and_still_answers_health(self):
        self.assertEqual(_probe_app(APP_ENV="development", ENGINE_SERVICE_KEY="k" * 40),
                         {"runs": [401, "SERVICE_UNAUTHORIZED"], "health": 200})

    def test_a_development_app_without_a_key_answers_503_unless_auth_is_off(self):
        self.assertEqual(_probe_app(APP_ENV="development"), {"runs": [503, "SERVICE_AUTH_NOT_CONFIGURED"], "health": 200})
        self.assertEqual(_probe_app(APP_ENV="development", ENGINE_SERVICE_AUTH="off"), {"runs": [503, None], "health": 200})

    def test_a_production_app_without_a_key_answers_503(self):
        self.assertEqual(_probe_app(APP_ENV="production"),
                         {"runs": [503, "SERVICE_AUTH_NOT_CONFIGURED"], "health": 200})


class RequireServiceIdentityTest(unittest.TestCase):
    """The deletions' router asks for the identity itself."""

    @staticmethod
    def _app() -> FastAPI:
        app = FastAPI()
        app.include_router(vector_deletions.router, dependencies=[Depends(service_auth.require_service_identity)])
        return app

    def test_without_the_middleware_nothing_is_deleted(self):
        with patch("routes.vector_deletions.get_milvus_clients_for_delete") as clients:
            paths = [route.path for route in vector_deletions.router.routes]
            self.assertGreaterEqual(len(paths), 4)
            for path in paths:
                answer = TestClient(self._app()).post(path, json={"customer_id": "CU-1", "memory_key": "MEM#1"},
                                                      headers={"X-Customer-Id": "CU-1"})
                self.assertEqual((answer.status_code, answer.json()["detail"]["code"]), (401, service_auth.UNAUTHORIZED), path)
        clients.assert_not_called()

    def test_behind_the_middleware_a_signed_request_is_served(self):
        app = self._app()
        service_auth.install(app, service_auth_support.settings())
        with patch("routes.vector_deletions.get_milvus_clients_for_delete", return_value=[]) as clients:
            answer = signed_client(app).post("/delete-memory-vectors", json={"customer_id": "CU-1", "memory_key": "MEM#1"})
        self.assertEqual(answer.status_code, 200, answer.text)
        clients.assert_called_once_with("CU-1")


class RequireTest(unittest.TestCase):
    def test_the_route_helpers_read_the_signed_identity(self):
        from fastapi import HTTPException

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
