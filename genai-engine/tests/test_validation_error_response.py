"""A 422 names the bad field and never echoes the body (UA-503). The default
FastAPI handler returns `input`, the whole body, which here carries
`llm_credentials`."""
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel

from routes import validation

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"  # joined at run time: no key-shaped literal in the source


class _Body(BaseModel):
    customer_id: str
    llm_credentials: dict = {}


def _app() -> FastAPI:
    app = FastAPI()
    validation.install(app)

    @app.post("/thing")
    async def thing(body: _Body):
        return {"ok": True}

    return app


class ValidationErrorResponseTest(unittest.TestCase):
    def test_the_body_is_not_echoed(self):
        client = TestClient(_app())
        response = client.post("/thing", json={"llm_credentials": {"openai_api_key": KEY}})
        self.assertEqual(response.status_code, 422)
        self.assertNotIn(KEY, response.text)
        self.assertNotIn("input", response.text)
        (error,) = response.json()["detail"]
        self.assertEqual(error["loc"], ["body", "customer_id"])
        self.assertEqual(error["type"], "missing")
        self.assertIn("required", error["msg"])

    def test_a_message_that_quotes_a_key_is_redacted(self):
        client = TestClient(_app())
        response = client.post("/thing", json={"customer_id": 1, "llm_credentials": KEY})
        self.assertEqual(response.status_code, 422)
        self.assertNotIn(KEY, response.text)

    def test_the_default_handler_would_have_echoed_it(self):
        app = FastAPI()

        @app.post("/thing")
        async def thing(body: _Body):
            return {"ok": True}

        response = TestClient(app).post("/thing", json={"llm_credentials": {"openai_api_key": KEY}})
        self.assertIn(KEY, response.text)


if __name__ == "__main__":
    unittest.main()
