"""The cloud's /turns route (UA-584): the identity comes from the proxy's
headers, a durable runtime that isn't up answers 503 so the proxy falls back
to its own path, a refusal carries the proxy's code, and a run streams only
for its owner. Run with `python -m unittest tests.test_turns_route`."""
import asyncio
import json
import pathlib
import unittest
from contextlib import nullcontext
from unittest.mock import AsyncMock, patch

from fastapi import Request

import runs
from routes import turns as route
from tests.service_auth_support import guarded_app, signed_client
from tests.test_engine_turn import MemoryStorage
from turn_semantics import results
from turn_semantics import turn as turns


TURN_RESULTS = pathlib.Path(__file__).parent / "fixtures" / "turn_results.json"


def client():
    return signed_client(guarded_app(route.router))


def _database_is_there(case: unittest.TestCase) -> None:
    there = patch.object(runs.durable_runtime, "answers", AsyncMock(return_value=True))
    there.start()
    case.addCleanup(there.stop)


BODY = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-5.4-nano"}, "prompt": {"prompt": "hi"},
        "conversationId": "", "client": "REACT_APP"}


class TurnsRouteTest(unittest.TestCase):
    def setUp(self):
        _database_is_there(self)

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

    ANSWERED = {"text": "Hi", "usage": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}, "status": "ok", "error": None, "saved": True}

    def _complete(self, *models):
        """The answer to a request for a model each of `models`: what its run came to, or what its start raised."""
        starts, outcomes = [], []
        for i, model in enumerate(models):
            raised = isinstance(model, Exception)
            starts.append(model if raised else turns.Turn(
                f"eng_cust-1_{i}", "cust-1", "conv", "m", f"r{i}", "OPENAI", "gpt-5.4-nano", "REACT_APP", None))
            outcomes += [] if raised else [model]
        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                patch.object(turns, "start", AsyncMock(side_effect=starts)) as self.start, \
                patch.object(turns, "finalized", AsyncMock(side_effect=outcomes)):
            return client().post("/turns/generate-text", json={**BODY, "aiConfig": [BODY["aiConfig"]] * len(models)},
                                 headers={"X-Customer-Id": "cust-1"})

    def test_once_a_model_has_answered_the_request_is_answered_with_a_result_for_each(self):
        """The proxy runs a turn itself that the engine didn't take: any answer but a 2xx. Its own tests read the same
        fixture, so a model that failed reads there as one that failed, not as an empty reply."""
        with self.assertLogs("turn_semantics.results", "ERROR"):
            response = self._complete(
                self.ANSWERED, {**self.ANSWERED, "saved": False},
                {**self.ANSWERED, "text": "Half an ans", "status": "error", "error": {"message": "The model is busy", "code": "VENDOR_OVERLOADED"}},
                {"text": "", "usage": {}, "status": "interrupted", "error": None, "saved": False},
                turns.TurnRefused(400, "GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL", model="gpt-5.4-nano"),
                RuntimeError("the table cust-1 is gone"))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-conversation-id"], "conv")
        self.assertEqual(response.json(), json.loads(TURN_RESULTS.read_text()))
        self.assertNotIn("the table", response.text)
        self.assertEqual([c.kwargs["beside"] and c.kwargs["beside"].run_id for c in self.start.call_args_list], [None] + ["eng_cust-1_0"] * 5)
        self.assertEqual([c.args[2]["conversationId"] for c in self.start.call_args_list], [""] + ["conv"] * 5)

    def test_a_first_model_that_is_refused_answers_the_request(self):
        response = self._complete(turns.TurnRefused(403, "CONVERSATION_WRITE_FORBIDDEN"), self.ANSWERED)
        self.assertEqual((response.status_code, response.json()), (403, {"code": "CONVERSATION_WRITE_FORBIDDEN"}))
        self.assertEqual(self.start.call_count, 1)

    def test_what_fails_after_a_run_was_started_never_fails_its_request(self):
        """The proxy runs a turn again that was answered with an error. So everything after the start can fail here, one by one."""
        started, prompt = [], BODY["prompt"]

        async def start_run(run_id, *_args, **_kwargs):
            started.append(run_id)

        async def finalize(_store, turn, *_args):
            turn.outcome = {"text": "Hi", "usage": {}, "status": "ok", "error": None}
            turn.followed.set()

        async def no_stream(*_args):
            raise RuntimeError("no")
            yield

        fails = {"side_effect": RuntimeError("no")}
        steps = [(turns, "finalize_in_background", fails), (turns, "stream", {"new": no_stream}), (turns, "finalized", fails), (results, "_answered", fails)]
        ids_ = ["é", "a\nb", "a\r\nX-Conversation-Id: c", "\x00", "\u2028", "😀", " "]
        cases = [(name, patch.object(module, name, **failing), {}) for module, name, failing in steps]
        cases += [(repr(id_), nullcontext(), {"prompt": {**prompt, "instructionId": id_, "instructionVersion": id_}}) for id_ in ids_]
        cases += [(repr(id_), nullcontext(), {"prompt": {**prompt, "instructionId": "i", "instructionVersion": id_}}) for id_ in ids_]
        cases += [("vendor", nullcontext(), {"aiConfig": {"aiVendor": "é\n", "model": "é\n"}})]
        for name, failing, change in cases:
            for path in ("-stream", ""):
                body = {**BODY, **change}
                store = turns.PortTurnStore(MemoryStorage())
                store.catalog_rates = lambda *_model: None
                with self.subTest(name, path=path), patch.object(route, "_ready", return_value=True), patch.object(route, "_store", store), \
                        patch("graph.instruction_loader.get_instruction_text", return_value="Cite every source."), \
                        patch.object(runs, "start_run", start_run), patch.object(turns, "finalize", finalize), failing:
                    started.clear()
                    answer = signed_client(guarded_app(route.router), raise_server_exceptions=False).post(
                        f"/turns/generate-text{path}", json=body if path else {**body, "aiConfig": [body["aiConfig"]]}, headers={"X-Customer-Id": "cust-1"})
                    self.assertEqual((answer.status_code, len(started)), (200, 1))
                    self.assertIn("x-response-message-id", answer.headers)

    def test_a_run_streams_and_is_withdrawn_only_for_its_owner(self):
        hexes = "0123456789abcdef" * 2
        withdraw = AsyncMock(return_value=None)
        with patch.object(route, "_ready", return_value=True), patch.object(runs, "withdraw", withdraw):
            for run_id in (f"eng_cust-2_{hexes}", f"test_cust-2_{hexes}", "eng_cust-1_abc", f"eng_cust-1_x_{hexes}", "run_abc", f"x_cust-1_{hexes}",
                           f"eng_cust-1_{hexes}0"):
                for answered in (client().get(f"/turns/runs/{run_id}/stream", headers={"X-Customer-Id": "cust-1"}),
                                 client().post(f"/turns/runs/{run_id}/withdraw", headers={"X-Customer-Id": "cust-1"})):
                    self.assertEqual((answered.status_code, answered.json()), (404, {"code": "GENERATION_RUN_NOT_FOUND"}), run_id)
            withdraw.assert_not_called()
            for run_id in (f"eng_cust-1_{hexes}", f"run_{hexes}", f"test_cust-1_{hexes}"):
                self.assertEqual(client().post(f"/turns/runs/{run_id}/withdraw", headers={"X-Customer-Id": "cust-1"}).status_code, 204)
                withdraw.assert_awaited_with(run_id)

    def test_a_turn_runs_under_the_id_the_proxy_gives_and_under_a_new_one_for_a_proxy_that_gives_none(self):
        """A proxy older than the id sends none; one that gives an id that isn't its customer's is refused before anything is saved."""
        given = "eng_cust-1_" + "0123456789abcdef" * 2
        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                patch.object(turns, "start", AsyncMock(side_effect=turns.TurnRefused(403, "STARTED"))) as start:
            for path, body in (("-stream", BODY), ("", {**BODY, "aiConfig": [BODY["aiConfig"]]})):
                def ask(query=""):
                    start.reset_mock()
                    return client().post(f"/turns/generate-text{path}{query}", json=body, headers={"X-Customer-Id": "cust-1"})

                self.assertEqual(ask(f"?runId={given}").json()["code"], "STARTED")
                self.assertEqual(start.call_args.kwargs["run_id"], given)
                minted = {ask().json()["code"] and start.call_args.kwargs["run_id"] for _ in range(2)}
                self.assertEqual(len(minted), 2)
                for run_id in minted:
                    self.assertRegex(run_id, "^eng_cust-1_[0-9a-f]{32}$")
                for other in (given.replace("cust-1", "cust-2"), "eng_cust-1_x", "", given + "0"):
                    self.assertEqual(ask(f"?runId={other}").status_code, 400, other)
                    start.assert_not_called()

    def test_a_turn_whose_run_id_is_taken_is_not_started(self):
        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                patch.object(turns, "start", AsyncMock(side_effect=runs.RunIdTaken("eng_cust-1_x", True))):
            for path, body in (("-stream", BODY), ("", {**BODY, "aiConfig": [BODY["aiConfig"]]})):
                answered = client().post(f"/turns/generate-text{path}", json=body, headers={"X-Customer-Id": "cust-1"})
                self.assertEqual((answered.status_code, answered.json()), (409, {"code": "GENERATION_RUN_ID_TAKEN"}))

    def test_a_request_sent_again_is_told_apart_before_anything_of_it_is_saved(self):
        given = "eng_cust-1_" + "0123456789abcdef" * 2
        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                patch.object(runs, "require_free", AsyncMock(side_effect=runs.RunIdTaken(given, False))) as asked, \
                patch.object(turns, "start", AsyncMock()) as start:
            for path, body in (("-stream", BODY), ("", {**BODY, "aiConfig": [BODY["aiConfig"]]})):
                answered = client().post(f"/turns/generate-text{path}?runId={given}", json=body, headers={"X-Customer-Id": "cust-1"})
                self.assertEqual((answered.status_code, answered.json()), (409, {"code": "GENERATION_RUN_ID_TAKEN"}))
            asked.assert_awaited_with(given)
            start.assert_not_called()

    def test_while_no_run_can_be_recorded_the_proxy_hears_so(self):
        """Once from the start that waited for it, then before anything of a turn is saved."""
        for path, body in (("-stream", BODY), ("", {**BODY, "aiConfig": [BODY["aiConfig"]]})):
            for can_start, starts in ((True, 1), (False, 0)):
                with self.subTest(path, can_start=can_start), patch.object(route, "_ready", return_value=True), patch.object(route, "store"), \
                        patch.object(runs, "can_start", AsyncMock(return_value=can_start)), \
                        patch.object(turns, "start", AsyncMock(side_effect=runs.StartGivenUp("r"))) as start:
                    answered = client().post(f"/turns/generate-text{path}", json=body, headers={"X-Customer-Id": "cust-1"})
                    self.assertEqual((answered.status_code, answered.json(), start.await_count), (503, {"code": "ENGINE_RUNS_AWAY"}, starts))

    def test_an_engine_that_isnt_up_doesnt_say_whose_a_turn_is(self):
        with patch.object(route, "_ready", return_value=False), patch.object(runs, "withdraw", AsyncMock()) as withdraw:
            answered = client().post("/turns/runs/eng_cust-1_" + "a" * 32 + "/withdraw", headers={"X-Customer-Id": "cust-1"})
        self.assertEqual((answered.status_code, answered.json()), (503, {"code": "ENGINE_STARTING"}))
        withdraw.assert_not_called()


class LongAnswerTest(unittest.IsolatedAsyncioTestCase):
    """The proxy gives a silent connection up after 300 s, and Fly after 60: the answer of a long turn stays open."""

    def setUp(self):
        _database_is_there(self)

    async def test_the_answer_starts_at_once_and_is_never_silent_for_long(self):
        self.assertLessEqual(turns.KEEPALIVE_SEC, 15)
        models = asyncio.get_running_loop().create_future()
        with patch.object(turns, "KEEPALIVE_SEC", 0.02):
            body = route._kept_open(models)
            self.assertEqual([await asyncio.wait_for(anext(body), 5) for _ in range(4)], [" "] * 4)
            models.set_result([{"text": "Grüße"}])
            rest = [part async for part in body]
        self.assertEqual(json.loads("".join(rest)), {"results": [{"text": "Grüße"}]})
        self.assertTrue(rest[-1].isascii())

    async def test_whoever_leaves_stops_no_model(self):
        """The turn is stored for them; its later models too. They leave between two spaces, or while the answer is waited for."""
        for waiting in (False, True):
            with self.subTest(waiting=waiting):
                await self._left(waiting)

    async def _left(self, waiting):
        first_answers, asked = asyncio.Event(), []

        async def finalized(store, turn):
            await first_answers.wait()
            return TurnsRouteTest.ANSWERED

        async def start(store, ident, body, config, **_):
            asked.append(config["model"])
            return turns.Turn(f"eng_{config['model']}", "cust-1", "conv", "m", "r", "OPENAI", config["model"], "REACT_APP", None)

        body = json.dumps({**BODY, "aiConfig": [{"aiVendor": "OPENAI", "model": model} for model in ("one", "two")]}).encode()
        request = Request({"type": "http", "method": "POST", "path": "/", "headers": [], "query_string": b""},
                          AsyncMock(return_value={"type": "http.request", "body": body, "more_body": False}))
        with patch.object(route, "_ready", return_value=True), patch.object(route, "store"), patch.object(turns, "finalized", finalized), \
                patch.object(turns, "start", start), patch.object(route, "_identity", return_value=turns.Identity("cust-1")):
            response = await route.generate_text(request)
            self.assertEqual(await anext(response.body_iterator), " ")
            models, = route._answering
            if waiting:
                reader = asyncio.create_task(anext(response.body_iterator))
                await asyncio.sleep(0.01)
                reader.cancel()
                await asyncio.wait({reader})
                self.assertTrue(reader.cancelled())
            await response.body_iterator.aclose()
            first_answers.set()
            self.assertEqual(len(await asyncio.wait_for(models, 5)), 2)
        self.assertEqual(asked, ["one", "two"])


if __name__ == "__main__":
    unittest.main()
