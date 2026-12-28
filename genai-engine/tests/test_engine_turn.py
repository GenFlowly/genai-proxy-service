"""The engine's turn (engine/turn_semantics/turn.py, UA-582/584/586): the
proxy's ids, rows and bookkeeping, the thread it sends, the reply it writes
and the frames it streams, over an in-memory store and a scripted run.

Run with `python -m unittest tests.test_engine_turn`.
"""
import asyncio
import importlib
import json
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from items import conversations
from turn_semantics import ids
from turn_semantics import turn as turns


class MemoryStorage:
    """The generic storage port in memory (what PortTurnStore needs)."""

    def __init__(self):
        self.rows: dict[tuple, dict] = {}

    def _pk(self, table, key):
        from ports.storage import TABLE_KEYS
        return key[TABLE_KEYS[table]]

    def get_item(self, account_id, table, key):
        return self.rows.get((account_id, table, self._pk(table, key)))

    def put_item(self, account_id, table, item):
        self.rows[(account_id, table, self._pk(table, item))] = {**item, "customerId": account_id}

    def update_item(self, account_id, table, key, changes):
        row = self.get_item(account_id, table, key)
        if row is not None:
            row.update(changes)
        return row

    def delete_item(self, account_id, table, key):
        self.rows.pop((account_id, table, self._pk(table, key)), None)

    def conversation_messages(self, account_id, conversation_id):
        return [r for (a, t, _), r in self.rows.items() if a == account_id and t == "Message"
                and r["conversationId"] == conversation_id]


class UsageRollupTest(unittest.TestCase):
    def test_a_helper_share_goes_to_its_own_models_row_and_the_rest_to_the_turns(self):
        from turn_semantics.usage import llm_rollup

        reply = {"aiConfig": [{"aiVendor": "OPENAI", "model": "gpt-5.4-nano"}], "inputTokens": 3_000_000,
                 "outputTokens": 1_000_000, "totalTokens": 4_000_000, "costUsd": 23.0}
        shares = [{"vendor": "OPENAI", "model": "gpt-5.4-nano", "input_tokens": 2_000_000, "output_tokens": 500_000, "cost_usd": 3.0},
                  {"vendor": "xai", "model": "grok-4.3", "input_tokens": 1_000_000, "output_tokens": 500_000, "cost_usd": 20.0}]
        helper, own = llm_rollup(reply, shares, "2026-12-23")
        self.assertEqual(helper["key"], "2026-12-23#llm#xai#grok-4.3")
        self.assertEqual((helper["add"]["costUsd"], helper["add"]["totalTokens"]), (20.0, 1_500_000))
        self.assertNotIn("requestCount", helper["add"])
        self.assertEqual(own["key"], "2026-12-23#llm#OPENAI#gpt-5.4-nano")
        self.assertEqual((own["add"]["requestCount"], own["add"]["costUsd"], own["add"]["inputTokens"],
                          own["add"]["totalTokens"]), (1, 3.0, 2_000_000, 2_500_000))

    def test_a_reply_without_tokens_adds_nothing(self):
        from turn_semantics.usage import llm_rollup

        self.assertEqual(llm_rollup({"aiConfig": [{"aiVendor": "OPENAI", "model": "m"}]}, [], "2026-12-23"), [])


class ScriptedRun:
    """run_events and the DBOS status of runs whose events the test supplies."""

    def __init__(self):
        self.events: dict[str, list[dict]] = {}

    def add(self, run_id, events):
        self.events[run_id] = [{"seq": i, "event": e, "terminal": "status" in e and "run_id" in e}
                               for i, e in enumerate(events, start=1)]

    async def read_since(self, run_id, from_seq=0, limit=500):
        return [r for r in self.events.get(run_id, []) if r["seq"] > from_seq]

    async def elapsed_ms(self, run_id):
        return 1200

    async def awaiting_input(self, run_id):
        return False


def body(prompt, conversation_id="", **extra):
    return {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-5.4-nano"},
            "prompt": {"instructionId": "", "instructionVersion": "", "prompt": prompt},
            "selectedResponseId": None, "conversationId": conversation_id, "client": "REACT_APP", **extra}


def rates(vendor, model):
    return {"input": 1.0, "output": 2.0} if model == "gpt-5.4-nano" else None


class EngineTurnCase(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        # setUp's patch of sys.modules forgets what a test was the first to import; this one takes seconds.
        importlib.import_module("litellm")

    def setUp(self):
        self.storage = MemoryStorage()
        self.store = turns.PortTurnStore(self.storage)
        self.run = ScriptedRun()
        self.started: list[tuple[str, dict]] = []
        run_events = type("run_events", (), {"read_since": self.run.read_since, "elapsed_ms": self.run.elapsed_ms,
                                             "awaiting_input": self.run.awaiting_input})
        patches = [
            patch.dict("sys.modules", {"run_events": run_events}),
            patch("runs.start_run", AsyncMock(side_effect=lambda rid, run_input: self.started.append((rid, run_input)))),
            patch.object(turns, "_status", AsyncMock(return_value=None)),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    async def _turn(self, request, events, run_id):
        self.run.add(run_id, events)
        started = await turns.start(self.store, turns.Identity("cust-1"), request, request["aiConfig"],
                                    run_id=run_id, rates=rates)
        await turns.finalized(self.store, started)
        return started

    def _message(self, message_id):
        return self.storage.get_item("cust-1", "Message", {"messageId": message_id})

    def _conversation(self, conversation_id):
        return self.storage.get_item("cust-1", "Conversation", {"conversationId": conversation_id})


class EngineTurnTest(EngineTurnCase):
    async def test_a_new_conversation_gets_the_proxys_ids_rows_and_title(self):
        events = [{"activity": {"v": 2, "at": 0, "type": "turn.start"}}, {"content": "Lisbon."},
                  {"usage": {"input_tokens": 1_000_000, "output_tokens": 500_000, "total_tokens": 1_500_000}},
                  {"stop_reason": "stop"},
                  {"status": "completed", "run_id": "r1", "generated_response": "Lisbon."}]
        started = await self._turn(body("Capital of Portugal?"), events, "r1")

        self.assertEqual(started.message_id, ids.user_message_id(started.conversation_id, "Capital of Portugal?", None, [], []))
        self.assertEqual(started.response_message_id, ids.response_message_id(started.message_id, "OPENAI"))
        user, reply = self._message(started.message_id), self._message(started.response_message_id)
        self.assertEqual((user["role"], user["previousMessageId"], user["sequence"]), ("user", "", 0))
        self.assertEqual(reply["role"], "assistant")
        self.assertEqual(reply["text"], "Lisbon.")
        self.assertEqual(reply["previousMessageId"], started.message_id)
        self.assertEqual(reply["sequence"], 1)
        self.assertEqual(reply["costUsd"], 2.0)
        self.assertEqual(reply["stopReason"], "stop")
        self.assertEqual(json.loads(reply["activityJson"]), [{"v": 2, "at": 0, "type": "turn.start"}])
        conversation = self._conversation(started.conversation_id)
        self.assertEqual(conversation["title"], "Capital of Portugal?")
        self.assertEqual(conversation["pendingRuns"], [])
        self.assertEqual(conversation["vendors"], ["OPENAI"])
        self.assertIn("lastReplyAt", conversation)
        self.assertEqual(self.started[0][1]["conversation_history"], [])
        self.assertEqual(self.started[0][1]["turn_id"], started.message_id)

    async def test_the_reply_adds_to_the_days_usage_row_of_its_model(self):
        events = [{"content": "Hi."}, {"usage": {"input_tokens": 1_000_000, "output_tokens": 500_000,
                                                 "total_tokens": 1_500_000, "extra": {"web_search_requests": 2}}},
                  {"status": "completed", "run_id": "r1"}]
        await self._turn(body("hi"), events, "r1")
        await self._turn(body("hi again"), events, "r2")
        rows = [r for (a, t, _), r in self.storage.rows.items() if t == "CustomerAIUsage"]
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertTrue(row["usageDate"].endswith("#llm#OPENAI#gpt-5.4-nano"))
        self.assertEqual((row["requestCount"], row["inputTokens"], row["costUsd"]), (2, 2_000_000, 4.0))
        self.assertEqual(row["extra.web_search_requests"], 4)

    async def test_a_follow_up_chains_off_the_reply_and_sends_the_thread(self):
        first = await self._turn(body("Capital of Portugal?"), [
            {"content": "Lisbon."}, {"status": "completed", "run_id": "r1"}], "r1")
        second = await self._turn(body("And of Spain?", first.conversation_id), [
            {"content": "Madrid."}, {"status": "completed", "run_id": "r2"}], "r2")

        user = self._message(second.message_id)
        self.assertEqual(user["previousMessageId"], first.response_message_id)
        self.assertEqual(user["sequence"], 2)
        self.assertEqual(self.started[1][1]["conversation_history"],
                         [{"role": "user", "content": "Capital of Portugal?"}, {"role": "assistant", "content": "Lisbon."}])
        self.assertEqual(self.started[1][1]["context_window"]["exclude_message_ids"], [first.response_message_id])
        self.assertEqual(self._conversation(first.conversation_id)["title"], "Capital of Portugal?")

    async def test_an_unknown_conversation_is_refused_as_the_proxy_refuses_it(self):
        with self.assertRaises(turns.TurnRefused) as refused:
            await turns.start(self.store, turns.Identity("cust-1"), body("hi", "nope"), body("hi")["aiConfig"])
        self.assertEqual((refused.exception.status, refused.exception.code), (403, "CONVERSATION_WRITE_FORBIDDEN"))
        self.assertEqual(self.started, [])

    async def test_a_turn_in_a_deleted_conversation_is_refused_before_anything_is_stored_or_run(self):
        first = await self._turn(body("hi"), [{"content": "Hi"}, {"status": "completed", "run_id": "r1"}], "r1")
        self._conversation(first.conversation_id)["archivedAt"] = "2026-12-28T00:00:00Z"
        before = dict(self.storage.rows)
        for request in (body("and now?", first.conversation_id),
                        body("hi", first.conversation_id, regenerateMessageId=first.message_id)):
            with self.assertRaises(turns.TurnRefused) as refused:
                await turns.start(self.store, turns.Identity("cust-1"), request, request["aiConfig"])
            self.assertEqual((refused.exception.status, refused.exception.code), (403, "CONVERSATION_DELETED"))
        self.assertEqual(self.storage.rows, before)
        self.assertEqual(len(self.started), 1)

    async def test_a_conversation_deleted_as_its_turn_starts_starts_no_run(self):
        first = await self._turn(body("hi"), [{"content": "Hi"}, {"status": "completed", "run_id": "r1"}], "r1")
        read = self.store.conversation_messages

        def deleted_meanwhile(account, conversation_id):
            messages = read(account, conversation_id)
            conversations.delete(self.storage, account, conversation_id)
            return messages

        with patch.object(self.store, "conversation_messages", deleted_meanwhile), self.assertRaises(turns.TurnRefused) as refused:
            await turns.start(self.store, turns.Identity("cust-1"), body("and now?", first.conversation_id), body("hi")["aiConfig"])
        self.assertEqual(refused.exception.code, "CONVERSATION_DELETED")
        self.assertEqual(self.storage.conversation_messages("cust-1", first.conversation_id), [])
        self.assertEqual(len(self.started), 1)

    async def test_a_reply_that_ends_after_the_deletion_leaves_only_its_cost(self):
        heard = []
        started = await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id="r1", rates=rates)
        conversations.delete(self.storage, "cust-1", started.conversation_id)
        self.run.add("r1", [{"content": "Hi"}, {"usage": {"input_tokens": 1_000_000, "output_tokens": 0, "total_tokens": 1_000_000}},
                            {"status": "completed", "run_id": "r1"}])
        with patch.object(turns, "turn_finished", [lambda turn, outcome: heard.append(turn)]):
            await turns.finalized(self.store, started)
        self.assertEqual(self.storage.conversation_messages("cust-1", started.conversation_id), [])
        self.assertIsNone(self._conversation(started.conversation_id))
        self.assertEqual(heard, [])
        usage = [r for (_, table, _), r in self.storage.rows.items() if table == "CustomerAIUsage"]
        self.assertEqual([(r["requestCount"], r["costUsd"]) for r in usage], [(1, 1.0)])

    async def test_the_request_checks(self):
        cases = [({**body("hi"), "aiConfig": {"model": "m"}}, "GENERATION_NO_AI_VENDOR"),
                 ({**body("hi"), "testRun": True}, "GENERATION_TEST_RUN_NEEDS_AGENT"),
                 ({**body("hi", "conv"), "testRun": True, "agentId": "a"}, "GENERATION_TEST_RUN_IN_CONVERSATION"),
                 ({**body("hi"), "responseSchema": {}, "tools": [{"name": "t"}]}, "GENERATION_SCHEMA_WITH_TOOLS")]
        for request, code in cases:
            with self.subTest(code), self.assertRaises(turns.TurnRefused) as refused:
                await turns.start(self.store, turns.Identity("cust-1"), request, request["aiConfig"])
            self.assertEqual(refused.exception.code, code)

    async def test_a_failed_run_keeps_its_coded_error_without_the_vendors_words(self):
        started = await self._turn(body("hi"), [
            {"status": "error", "run_id": "r1", "error": "Key rejected", "error_type": "auth",
             "code": "TURN_KEY_REJECTED", "params": {"provider": "openai"}, "detail": "sk-...abcd"}], "r1")
        reply = self._message(started.response_message_id)
        self.assertEqual(json.loads(reply["errorJson"]),
                         {"error": "Key rejected", "code": "TURN_KEY_REJECTED", "params": {"provider": "openai"}})

    async def test_the_stream_is_the_proxys_frames(self):
        self.run.add("r1", [{"content": "Hi"}, {"status": "completed", "run_id": "r1", "generated_response": "Hi"}])
        out = [f async for f in turns.stream("r1")]
        self.assertEqual(out[0], " ")
        self.assertEqual(out[1:], ['{"t":"run","v":"r1","s":0,"ms":1200}\n', '{"t":"c","v":"Hi","s":1}\n',
                                   '{"t":"done","status":"ok","s":2}\n'])


class SlowStore(turns.PortTurnStore):
    """A store whose reply write waits for `release`, or fails."""

    def __init__(self, storage):
        super().__init__(storage)
        self.release = threading.Event()
        self.release.set()
        self.fails = False

    def put_message(self, account_id, item):
        if item["role"] == "assistant":
            self.release.wait(10)
            if self.fails:
                raise RuntimeError("the table is gone")
        super().put_message(account_id, item)


class DoneAfterTheSaveTest(EngineTurnCase):
    """`done` says the reply can be read: the page asks for its usage next (UA-822)."""

    END = [{"content": "Hi"}, {"status": "completed", "run_id": "r1", "generated_response": "Hi"}]

    def setUp(self):
        super().setUp()
        self.store = SlowStore(self.storage)
        self.addCleanup(self.store.release.set)
        counted = patch.object(turns, "count")
        self.count = counted.start()
        self.addCleanup(counted.stop)

    async def _running(self):
        started = await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id="r1")
        await asyncio.sleep(0.02)  # the finalizer looked once, found nothing and sleeps
        return started

    async def _frames(self, started, run_id="r1", from_seq=0):
        """The stream's frames, and whether the reply was saved when `done` came."""
        out, saved = [], None
        async for frame in turns.stream(run_id, from_seq):
            out.append(frame)
            if '"t":"done"' in frame:
                saved = self._message(started.response_message_id) is not None
                self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"] == [], saved)
        return out, saved

    async def test_the_reply_can_be_read_when_done_comes(self):
        started = await self._running()
        self.run.add("r1", self.END)
        frames, saved = await self._frames(started)
        self.assertTrue(saved)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.count.assert_not_called()

    async def test_the_listener_wakes_the_save(self):
        with patch.object(turns, "POLL_SEC", 60):
            started = await self._running()
            self.run.add("r1", self.END)
            _, saved = await self._frames(started)
        self.assertTrue(saved)

    async def test_a_waking_before_the_end_can_be_read_sends_the_save_back_to_sleep(self):
        with patch.object(turns, "POLL_SEC", 60), patch.object(self.run, "read_since", AsyncMock(return_value=[])) as read:
            with patch("run_events.read_since", read):
                await self._running()
                turns._ended["r1"].set()
                await asyncio.sleep(0.1)
                self.assertEqual(read.await_count, 2)

    async def test_every_listener_gets_done_after_the_save(self):
        started = await self._running()
        self.run.add("r1", self.END)
        for frames, saved in await asyncio.gather(self._frames(started), self._frames(started), self._frames(started, from_seq=1)):
            self.assertTrue(saved)
            self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')

    async def test_a_save_that_hangs_holds_done_back_for_the_limit_only_and_still_ends(self):
        started = await self._running()
        self.store.release.clear()
        self.run.add("r1", self.END)
        with patch.object(turns, "SAVE_WAIT_SEC", 0.1), self.assertLogs(turns.logger, "WARNING"):
            frames, saved = await asyncio.wait_for(self._frames(started), 5)
        self.assertFalse(saved)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.count.assert_called_once_with("turn_done_unsaved_total", reason="late")
        self.store.release.set()
        await turns.finalized(self.store, started)
        self.assertEqual(self._message(started.response_message_id)["text"], "Hi")

    async def test_a_save_that_fails_does_not_keep_the_reply_from_ending(self):
        started = await self._running()
        self.store.fails = True
        self.run.add("r1", self.END)
        with self.assertLogs(turns.logger, "ERROR"):
            frames = [f async for f in turns.stream("r1")]
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.count.assert_called_once_with("turn_done_unsaved_total", reason="failed")
        self.assertIsNone(self._message(started.response_message_id))

    async def test_a_listener_who_leaves_during_the_wait_does_not_stop_the_save(self):
        started = await self._running()
        self.store.release.clear()
        self.run.add("r1", self.END)
        frames = []

        async def listen():
            async for frame in turns.stream("r1"):
                frames.append(frame)

        listener = asyncio.create_task(listen())
        await asyncio.sleep(0.1)
        self.assertEqual(frames[-1], '{"t":"c","v":"Hi","s":1}\n')
        listener.cancel()
        await asyncio.gather(listener, return_exceptions=True)
        saving = turns._finalizers["r1"]
        self.store.release.set()
        await saving
        self.assertEqual(self._message(started.response_message_id)["text"], "Hi")
        self.assertEqual((turns._finalizers, turns._ended), ({}, {}))

    async def test_a_cancelled_run_ends_cancelled_after_its_partial_reply_is_saved(self):
        started = await self._running()
        self.run.add("r1", self.END[:1])
        with patch.object(turns, "_status", AsyncMock(return_value=SimpleNamespace(status="CANCELLED"))):
            frames, saved = await self._frames(started)
        self.assertTrue(saved)
        self.assertEqual(frames[-1], '{"t":"done","status":"cancelled","s":1}\n')
        self.assertEqual(self._message(started.response_message_id)["stopReason"], "cancelled")

    async def test_a_run_that_waits_for_approval_goes_on_without_a_save(self):
        started = await self._running()
        self.run.add("r1", [{"awaiting_input": {"request_id": "q1"}}])
        frames = []

        async def listen():
            async for frame in turns.stream("r1"):
                frames.append(frame)

        listener = asyncio.create_task(listen())
        await asyncio.sleep(0.1)
        self.assertFalse(listener.done())
        self.assertIsNone(self._message(started.response_message_id))
        self.assertNotIn('"t":"done"', "".join(frames))
        self.run.add("r1", [{"awaiting_input": {"request_id": "q1"}}, *self.END])
        await asyncio.wait_for(listener, 5)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":3}\n')
        self.assertIsNotNone(self._message(started.response_message_id))

    async def test_a_reconnect_after_the_end_gets_the_same_frames_at_once(self):
        started = await self._turn(body("hi"), self.END, "r1")
        await asyncio.sleep(0)
        with patch.object(turns.asyncio, "wait", side_effect=AssertionError("nothing to wait for")):
            frames, saved = await self._frames(started, from_seq=1)
        self.assertTrue(saved)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')


if __name__ == "__main__":
    unittest.main()
