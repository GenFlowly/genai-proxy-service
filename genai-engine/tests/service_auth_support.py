"""Signs test requests the way the proxy signs its calls to the engine
(hosts/cloud/service_auth.py), so route tests run behind the real check.

The signing client also does what the proxy promises: a customer_id or
runner_id a request names in its JSON body or query goes out as X-Customer-Id
or X-Runner-Id too, unless the test set that header itself.
"""
import json
import secrets
import time
from typing import Optional
from urllib.parse import parse_qsl

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.requests import Request

import service_auth

try:
    import httpx2 as httpx
except ImportError:
    import httpx

TEST_KEY = secrets.token_hex(32)


def settings(key: Optional[str] = TEST_KEY, mode: str = service_auth.ENFORCE, production: bool = False,
             report_until: Optional[float] = None, previous_key: Optional[str] = None,
             previous_until: Optional[float] = None):
    return service_auth.Settings(key=key.encode() if key else None, mode=mode, production=production,
                                 max_body=service_auth.DEFAULT_MAX_BODY, report_until=report_until,
                                 previous_key=previous_key.encode() if previous_key else None,
                                 previous_until=previous_until)


def guarded_app(*routers, key: Optional[str] = TEST_KEY, mode: str = service_auth.ENFORCE, production: bool = False,
                clock=time.time, nonces=None, report_until: Optional[float] = None, previous_key: Optional[str] = None,
                previous_until: Optional[float] = None) -> FastAPI:
    """An app behind the check. Report mode lasts an hour from the clock's now unless [report_until] says."""
    if mode == service_auth.REPORT and report_until is None:
        report_until = clock() + 3600
    app = FastAPI()
    service_auth.install(app, settings(key, mode, production, report_until, previous_key, previous_until),
                         clock=clock, nonces=nonces)
    for router in routers:
        app.include_router(router)
    return app


def signed_headers(method: str, target: str, body: bytes = b"", *, key: str = TEST_KEY, customer: Optional[str] = None,
                   client_app: Optional[str] = None, runner: Optional[str] = None, scope: Optional[str] = None,
                   timestamp: Optional[str] = None, nonce: Optional[str] = None) -> dict:
    timestamp = timestamp or str(int(time.time()))
    nonce = nonce or secrets.token_hex(16)
    message = service_auth.canonical(method, target, timestamp, nonce, customer or "", client_app or "", runner or "",
                                     service_auth.body_digest(body), scope)
    headers = {"X-Service-Timestamp": timestamp, "X-Service-Nonce": nonce,
               "X-Service-Signature": service_auth.signature(key.encode(), message)}
    for name, value in (("X-Customer-Id", customer), ("X-Client-App", client_app), ("X-Runner-Id", runner),
                        ("X-Service-Scope", scope)):
        if value is not None:
            headers[name] = value
    return headers


def _claimed(request: httpx.Request, field: str) -> Optional[str]:
    try:
        body = json.loads(request.content) if request.content else None
    except ValueError:
        body = None
    if isinstance(body, dict) and isinstance(body.get(field), str):
        return body[field]
    for name, value in parse_qsl(request.url.query.decode("ascii"), keep_blank_values=True):
        if name == field:
            return value
    return None


class Signer(httpx.Auth):
    requires_request_body = True

    def __init__(self, key: str = TEST_KEY, mirror_identity: bool = True):
        self.key = key
        self.mirror_identity = mirror_identity

    def auth_flow(self, request: httpx.Request):
        if self.mirror_identity:
            for header, field in (("X-Customer-Id", "customer_id"), ("X-Runner-Id", "runner_id")):
                claimed = _claimed(request, field)
                if header not in request.headers and claimed is not None:
                    request.headers[header] = claimed
        request.headers.update(signed_headers(
            request.method, request.url.raw_path.decode("ascii"), request.content, key=self.key,
            customer=request.headers.get("X-Customer-Id"), client_app=request.headers.get("X-Client-App"),
            runner=request.headers.get("X-Runner-Id"), scope=request.headers.get("X-Service-Scope")))
        yield request


def signed_client(app: FastAPI, *, key: str = TEST_KEY, mirror_identity: bool = True, **kwargs) -> TestClient:
    client = TestClient(app, **kwargs)
    client.auth = Signer(key, mirror_identity)
    return client


def signed_request(customer_id: str = "", runner_id: str = "", client_app: str = "", scope: str = "") -> Request:
    """A request as the check leaves it, for a test that calls a route function directly."""
    identity = service_auth.ServiceIdentity(customer_id, client_app, runner_id, scope, signed=True)
    return Request({"type": "http", "method": "POST", "path": "/", "headers": [], "query_string": b"",
                    "state": {service_auth.STATE_KEY: identity}})


def signed_call(route, req, *args, **kwargs):
    """Calls a route function directly, with a request signed for the customer [req] names."""
    return route(req, signed_request(getattr(req, "customer_id", None) or ""), *args, **kwargs)
