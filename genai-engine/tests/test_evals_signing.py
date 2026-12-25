"""
The eval runner signs its requests the way the proxy does, so it runs against a
server that enforces the service identity (hosts/cloud/service_auth.py).

Run with `python -m unittest tests.test_evals_signing`.
"""
import importlib.util
import json
import os
import pathlib
import unittest
from unittest.mock import patch

from fastapi import APIRouter, Request
from fastapi.testclient import TestClient

import service_auth
from tests.service_auth_support import TEST_KEY, guarded_app

RUNNER = pathlib.Path(__file__).resolve().parent.parent / "evals" / "run_evals.py"


def _runner():
    spec = importlib.util.spec_from_file_location("run_evals", RUNNER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _app():
    router = APIRouter()

    @router.post("/retrieve")
    async def retrieve(request: Request):
        return {"customer": service_auth.require_customer(request, None)}

    return guarded_app(router)


class EvalSigningTest(unittest.TestCase):
    def test_a_signed_eval_request_passes_the_check(self):
        body = json.dumps({"customer_id": "CU-eval", "raw_data": {"query_data": "hi"}}).encode()
        with patch.dict(os.environ, {"ENGINE_SERVICE_KEY": TEST_KEY}):
            headers = _runner()._signed_headers("POST", "/retrieve", body, "CU-eval")
        response = TestClient(_app()).post("/retrieve", content=body,
                                           headers={"Content-Type": "application/json", **headers})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"customer": "CU-eval"})

    def test_without_the_key_nothing_is_signed_and_the_server_refuses(self):
        body = b"{}"
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ENGINE_SERVICE_KEY", None)
            self.assertEqual(_runner()._signed_headers("POST", "/retrieve", body, "CU-eval"), {})
        self.assertEqual(TestClient(_app()).post("/retrieve", content=body).status_code, 401)


if __name__ == "__main__":
    unittest.main()
