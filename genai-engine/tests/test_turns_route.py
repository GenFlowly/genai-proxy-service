"""The cloud's /turns route (UA-584): the identity comes from the proxy's
headers, a durable runtime that isn't up answers 503 so the proxy falls back
to its own path, a refusal carries the proxy's code, and a run streams only
for its owner. Run with `python -m unittest tests.test_turns_route`."""
import unittest
from unittest.mock import AsyncMock, patch


from routes import turns as route
from tests.service_auth_support import guarded_app, signed_client
from turn_semantics import turn as turns


def client():
    return signed_client(guarded_app(route.router))


BODY = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-5.4-nano"}, "prompt": {"prompt": "hi"},
        "conversationId": "", "client": "REACT_APP"}


class TurnsRouteTest(unittest.TestCase):
    def test_no_identity_is_refused(self):
        self.assertEqual(client().post("/turns/generate-text-stream", json=BODY).status_code, 400)

    def test_an_engine_that_isnt_up_answers_503(self):
        with patch.object(route, "_ready", return_value=False):
            response = client().post("/turns/generate-text-stream", json=BODY, headers={"X-Customer-Id": "cust-1"})
        self.assertEqual((response.status_code, response.json()["code"]), (503, "ENGINE_STARTING"))

    def test_a_refusal_carries_the_proxys_code(self):
        with patch.object(route, "_ready", return_value=True), \
                patch.object(turns, "start", AsyncMock(side_effect=turns.TurnRefused(403, "CONVERSATION_WRITE_FORBIDDEN"))), \
                patch.object(route, "store"):
            response = client().post("/turns/generate-text-stream", json=BODY, headers={"X-Customer-Id": "cust-1"})
        self.assertEqual((response.status_code, response.json()), (403, {"code": "CONVERSATION_WRITE_FORBIDDEN"}))

    def test_a_name_or_an_id_longer_than_the_message_index_keeps_is_refused_before_anything_is_saved(self):
        long, longest = "x" * (route.MAX_TURN_FIELD_CHARS + 1), "x" * route.MAX_TURN_FIELD_CHARS
        config, prompt = BODY["aiConfig"], BODY["prompt"]
        bodies = {**{f: {"aiConfig": {**config, f: long}} for f in ("aiVendor", "model", "thinkingLevel")},
                  **{f: {"prompt": {**prompt, f: long}} for f in ("instructionId", "instructionVersion")},
                  "selectedResponseId": {"selectedResponseId": long}}
        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                patch.object(turns, "start", AsyncMock(side_effect=turns.TurnRefused(403, "STARTED"))) as start:
            for field, change in bodies.items():
                for path, body in (("stream", {**BODY, **change}), ("", {**BODY, **change, "aiConfig": [{**config, **change.get("aiConfig", {})}]})):
                    response = client().post("/turns/generate-text" + (path and "-" + path), json=body, headers={"X-Customer-Id": "cust-1"})
                    self.assertEqual((response.status_code, response.json()["code"]), (400, "GENERATION_FIELD_TOO_LONG"), field)
            start.assert_not_called()
            client().post("/turns/generate-text-stream", json={**BODY, "selectedResponseId": longest}, headers={"X-Customer-Id": "cust-1"})
            start.assert_called_once()

    def test_a_request_for_more_models_than_the_proxy_takes_is_refused_before_anything_is_saved(self):
        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                patch.object(turns, "start", AsyncMock(side_effect=turns.TurnRefused(403, "STARTED"))) as start:
            def ask(models):
                return client().post("/turns/generate-text", json={**BODY, "aiConfig": [BODY["aiConfig"]] * models}, headers={"X-Customer-Id": "cust-1"})

            response = ask(route.MAX_TURN_MODELS + 1)
            self.assertEqual((response.status_code, response.json()), (400, {"code": "GENERATION_TOO_MANY_MODELS", "params": {"max": "50"}}))
            start.assert_not_called()
            self.assertEqual(ask(route.MAX_TURN_MODELS).json()["code"], "STARTED")

    def test_a_run_is_started_under_an_id_that_names_its_owner_and_streams_with_the_headers(self):
        started = turns.Turn("eng_cust-1_x", "cust-1", "conv", "m", "r", "OPENAI", "gpt-5.4-nano", "REACT_APP", None)

        async def frames(run_id, from_seq, disconnected):
            yield " "
            yield '{"t":"done","status":"ok"}\n'

        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                patch.object(turns, "start", AsyncMock(return_value=started)) as start, \
                patch.object(turns, "stream", frames):
            response = client().post("/turns/generate-text-stream", json=BODY, headers={"X-Customer-Id": "cust-1"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.text, ' {"t":"done","status":"ok"}\n')
        self.assertEqual((response.headers["x-conversation-id"], response.headers["x-response-message-id"]), ("conv", "r"))
        self.assertTrue(start.call_args.kwargs["run_id"].startswith("eng_cust-1_"))
        self.assertEqual(response.headers["x-engine-run-id"], "eng_cust-1_x")

    def test_a_run_streams_only_for_its_owner(self):
        response = client().get("/turns/runs/eng_cust-2_abc/stream", headers={"X-Customer-Id": "cust-1"})
        self.assertEqual(response.status_code, 404)


if __name__ == "__main__":
    unittest.main()
