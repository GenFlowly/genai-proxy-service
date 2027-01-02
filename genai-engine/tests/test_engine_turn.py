"""The engine's turn (engine/turn_semantics/turn.py, UA-582/584/586): the
proxy's ids, rows and bookkeeping, the thread it sends, the reply it writes
and the frames it streams, over an in-memory store and a scripted run.

Run with `python -m unittest tests.test_engine_turn`.
"""
import asyncio
import datetime
import importlib
import json
import pathlib
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import ports
from items import conversations
from turn_semantics import ids, results
from turn_semantics import turn as turns

TURN_MESSAGES = (pathlib.Path(__file__).resolve().parents[2]
                 / "genai-proxy-server" / "src" / "main" / "kotlin" / "messages" / "TurnMessage.kt")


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

    def add(self, run_id, events, at=None):
        """`at`, else now, is when the last of the events was; the others were a second apart before it."""
        last = time.time() if at is None else at
        self.events[run_id] = [{"seq": i, "event": e, "terminal": "status" in e and "run_id" in e, "at": last - len(events) + i}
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
            patch("runs.start_run", AsyncMock(side_effect=lambda rid, run_input, reply=None, within=None: self.started.append((rid, run_input)))),
            patch("runs.withdraw", AsyncMock(return_value=None)),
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


class PickedInstructionTest(EngineTurnCase):
    DONE = [{"content": "Ok."}, {"status": "completed", "run_id": "r", "generated_response": "Ok."}]

    def _picked(self, version="2"):
        request = body("Review the README")
        request["prompt"].update(instructionId="INS-1", instructionVersion=version)
        return request

    async def test_the_model_and_the_coding_step_get_its_text_and_the_messages_keep_it(self):
        with patch("graph.instruction_loader.get_instruction_text", return_value="Cite every source.") as read:
            self.run.add("r", self.DONE)
            started = await turns.start(self.store, turns.Identity("cust-1", runner_id="mac"), self._picked(),
                                        self._picked()["aiConfig"], run_id="r", rates=rates)
            await turns.finalized(self.store, started)
        read.assert_called_once_with("INS-1", 2, "cust-1")
        sent = self.started[0][1]
        self.assertEqual(sent["system_prompt"], "Cite every source.")
        self.assertEqual(sent["coding_instruction"], {"id": "INS-1", "name": None, "version": "2", "text": "Cite every source."})
        for message_id in (started.message_id, started.response_message_id):
            self.assertEqual(self._message(message_id)["systemPrompt"], "Cite every source.")

    async def test_without_a_mac_to_run_on_only_the_model_gets_it(self):
        with patch("graph.instruction_loader.get_instruction_text", return_value="Cite every source."):
            await self._turn(self._picked(), self.DONE, "r")
        self.assertEqual(self.started[0][1]["system_prompt"], "Cite every source.")
        self.assertIsNone(self.started[0][1]["coding_instruction"])

    async def test_one_the_account_may_not_read_is_left_out(self):
        with patch("graph.instruction_loader.get_instruction_text", return_value=None):
            await self._turn(self._picked(), self.DONE, "r")
        self.assertIsNone(self.started[0][1]["system_prompt"])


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

    async def _chat(self, name=""):
        """A conversation of one turn, and the reply of a second turn that was never saved."""
        first = await self._turn(body("My name is Ada"), [{"content": "Hello Ada"}, {"status": "completed", "run_id": f"{name}r1"}], f"{name}r1")
        with patch.object(self.store, "put_message", lambda account, item, at=None: item["role"] == "user" and
                          turns.PortTurnStore.put_message(self.store, account, item, at) or None), \
                patch.object(turns, "_saving", set()):
            lost = await self._turn(body("Tell me a joke", first.conversation_id), [{"status": "completed", "run_id": f"{name}r2"}], f"{name}r2")
        self.assertIsNone(self._message(lost.response_message_id))
        self.started.clear()
        return first, lost

    async def test_a_prompt_after_a_reply_that_was_not_saved_goes_on_from_the_latest_message(self):
        first, lost = await self._chat()
        for text, selected in (("What is my name?", lost.response_message_id), ("And now?", None)):
            with self.subTest(selected=selected):
                before = max(m["sequence"] for m in self.storage.conversation_messages("cust-1", first.conversation_id))
                latest = max(self.storage.conversation_messages("cust-1", first.conversation_id), key=lambda m: m["sequence"])["messageId"]
                turn = await turns.start(self.store, turns.Identity("cust-1"), body(text, first.conversation_id, selectedResponseId=selected),
                                         body("")["aiConfig"])
                prompt = self._message(turn.message_id)
                self.assertEqual((prompt["previousMessageId"], prompt["sequence"]), (latest, before + 1))
                history = [m["content"] for m in self.started[-1][1]["conversation_history"]]
                self.assertEqual(history[:3], ["My name is Ada", "Hello Ada", "Tell me a joke"])

    async def test_an_id_of_another_conversation_brings_nothing_of_it(self):
        other, _ = await self._chat()
        chat = await self._turn(body("Hi"), [{"content": "Hello"}, {"status": "completed", "run_id": "r3"}], "r3")
        for conversation, previous, history in ((chat.conversation_id, chat.response_message_id, ["Hi", "Hello"]), ("", "", [])):
            turn = await turns.start(self.store, turns.Identity("cust-1"),
                                     body("What is my name?", conversation, selectedResponseId=other.response_message_id), body("")["aiConfig"])
            self.assertEqual(self._message(turn.message_id)["previousMessageId"], previous)
            self.assertEqual([m["content"] for m in self.started[-1][1]["conversation_history"]], history)
            self.assertNotIn("Ada", json.dumps(self.started[-1][1]))

    async def test_a_prompt_sent_again_after_its_reply_was_lost_is_the_same_prompt_unless_it_names_that_reply(self):
        first, lost = await self._chat()
        for selected in (first.response_message_id, None):
            again = await turns.start(self.store, turns.Identity("cust-1"),
                                      body("Tell me a joke", first.conversation_id, selectedResponseId=selected), body("")["aiConfig"])
            self.assertEqual((again.message_id, again.response_message_id), (lost.message_id, lost.response_message_id))
            self.assertEqual([m["content"] for m in self.started[-1][1]["conversation_history"]], ["My name is Ada", "Hello Ada"])
        self.assertEqual(len(self.storage.conversation_messages("cust-1", first.conversation_id)), 3)
        with_a_file = body("Tell me a joke", first.conversation_id)
        with_a_file["prompt"]["attachments"] = [{"attachmentId": "a1", "s3Key": "customers/cust-1/a1"}]
        other = await turns.start(self.store, turns.Identity("cust-1"), with_a_file, body("")["aiConfig"])
        self.assertNotEqual(other.message_id, lost.message_id)

    async def test_a_new_prompt_follows_what_the_proxy_has_it_follow(self):
        """The cases that the proxy's UnsavedReplyTest sends too."""
        from tests import test_chat_parents as cases

        for n, case in enumerate(cases.CASES):
            for names, follows, *repeats in case["next"]:
                with self.subTest(case["name"], names=names):
                    chat = f"chat-{n}-{names}"
                    self.storage.put_item("cust-1", "Conversation", {"conversationId": chat, "client": "REACT_APP"})
                    for row in cases.stored(case, f"{chat} "):
                        self.storage.put_item("cust-1", "Message", {**row, "conversationId": chat})
                    turn = await turns.start(self.store, turns.Identity("cust-1"),
                                             body((repeats or ["Next"])[0], chat, selectedResponseId=cases.id_of(names, f"{chat} ")), body("")["aiConfig"])
                    self.assertEqual(len(self.storage.conversation_messages("cust-1", chat)), len(case["messages"]) + 1)
                    self.assertEqual((turn.previous_message_id, self._message(turn.message_id)["previousMessageId"]), (f"{chat} {follows}",) * 2)

    async def test_a_later_turn_sees_what_was_before_a_reply_that_was_not_saved(self):
        """Also in a chat whose prompt an earlier release stored after that reply, by its id and without a number."""
        history = ["My name is Ada", "Hello Ada", "Tell me a joke"]
        for number in (3, 0):
            with self.subTest(number=number):
                first, lost = await self._chat(f"chat-{number}")
                prompt = {"messageId": f"u-{number}", "conversationId": first.conversation_id, "customerId": "cust-1", "role": "user",
                          "text": "Another", "previousMessageId": lost.response_message_id, "sequence": number, "client": "REACT_APP",
                          "aiConfig": [body("")["aiConfig"]]}
                reply = {**prompt, "messageId": f"a-{number}", "role": "assistant", "text": "A second joke",
                         "previousMessageId": prompt["messageId"], "sequence": 4}
                for message in (prompt, reply):
                    self.store.put_message("cust-1", turns.rows.message_item(message))
                for request, sent in ((body("What is my name?", first.conversation_id, selectedResponseId=reply["messageId"]), history + ["Another", "A second joke"]),
                                      (body("Another", first.conversation_id, regenerateMessageId=prompt["messageId"]), history)):
                    await turns.start(self.store, turns.Identity("cust-1"), request, body("")["aiConfig"])
                    self.assertEqual([m["content"] for m in self.started[-1][1]["conversation_history"]], sent)

    async def test_a_prompt_joins_its_copy_of_another_models_request_also_when_that_has_answered(self):
        first, lost = await self._chat()
        request = body("What is my name?", first.conversation_id, selectedResponseId=lost.response_message_id)
        one = await self._turn(request, [{"content": "Ada"}, {"status": "completed", "run_id": "r3"}], "r3")
        two = await turns.start(self.store, turns.Identity("cust-1"), request, {"aiVendor": "GEMINI", "model": "m"})
        self.assertEqual((one.message_id, one.previous_message_id), (two.message_id, two.previous_message_id))
        self.assertEqual([m["content"] for m in self.started[-1][1]["conversation_history"]], ["My name is Ada", "Hello Ada", "Tell me a joke"])

    async def test_the_models_of_one_prompt_share_it_after_a_reply_that_was_not_saved(self):
        first, lost = await self._chat()
        request = body("What is my name?", first.conversation_id, selectedResponseId=lost.response_message_id)
        one, two = [await turns.start(self.store, turns.Identity("cust-1"), request, {"aiVendor": vendor, "model": "m"})
                    for vendor in ("OPENAI", "GEMINI")]
        self.assertEqual(one.message_id, two.message_id)
        self.assertNotEqual(one.response_message_id, two.response_message_id)
        self.assertEqual(self.started[0][1]["conversation_history"], self.started[1][1]["conversation_history"])

    async def test_the_models_of_one_request_answer_the_same_prompt(self):
        """One after another, so the first one's reply is stored when the next starts; or it isn't."""
        for new in (True, False):
            for stored in (True, False):
                with self.subTest(new=new, stored=stored):
                    chat = None if new else await self._turn(
                        body("My name is Ada"), [{"content": "Hello Ada"}, {"status": "completed", "run_id": f"r-{stored}"}], f"r-{stored}")
                    conversation, history = (chat.conversation_id, ["My name is Ada", "Hello Ada"]) if chat else ("", [])
                    self.started.clear()
                    request = body("Tell me a joke", conversation)
                    run_id = f"r-{new}-{stored}"
                    if stored:
                        first = await self._turn(request, [{"content": "Why did"}, {"status": "completed", "run_id": run_id}], run_id)
                    else:
                        first = await turns.start(self.store, turns.Identity("cust-1"), request, body("")["aiConfig"])
                    request = {**request, "conversationId": first.conversation_id}
                    others = [await turns.start(self.store, turns.Identity("cust-1"), request, {"aiVendor": vendor, "model": "m"}, beside=first)
                              for vendor in ("OPENAI", "GEMINI")]
                    self.assertEqual({turn.message_id for turn in others}, {first.message_id})
                    self.assertEqual(len({turn.response_message_id for turn in (first, *others)}), 3)
                    for _, sent in self.started:
                        self.assertEqual([m["content"] for m in sent["conversation_history"]], history)
                    prompts = [m for m in self.storage.conversation_messages("cust-1", first.conversation_id)
                               if m["role"] == "user" and m["text"] == request["prompt"]["prompt"]]
                    self.assertEqual(len(prompts), 1)

    async def test_nothing_after_the_start_of_the_run_can_fail_the_request(self):
        """Whoever hears of a failure has the turn run, and paid for, again."""
        test = self

        class Gone(turns.PortTurnStore):
            def __getattribute__(self, name):
                if test.started and not name.startswith("_"):
                    raise RuntimeError("the database is away")
                return super().__getattribute__(name)

        started = await turns.start(Gone(self.storage), turns.Identity("cust-1"), body("hi", agentId="a"), body("hi")["aiConfig"], run_id="r1")
        self.assertIn("r1", turns._finalizers)
        self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [started.pending_entry])
        turns._finalizers["r1"].cancel()

    async def test_no_run_starts_whose_mark_can_not_be_kept(self):
        with patch.object(self.store, "add_pending_run", side_effect=RuntimeError("no answer")), self.assertRaises(RuntimeError):
            await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"])
        self.assertEqual(self.started, [])

    async def test_a_run_that_does_not_start_leaves_no_mark(self):
        with patch("runs.start_run", AsyncMock(side_effect=RuntimeError("no answer"))), self.assertRaises(RuntimeError):
            await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"])
        await asyncio.wait_for(asyncio.gather(*turns._dropping), 5)
        conversation, = [r for (_, table, _), r in self.storage.rows.items() if table == "Conversation"]
        self.assertEqual(conversation["pendingRuns"], [])

    async def test_an_unknown_conversation_is_refused_as_the_proxy_refuses_it(self):
        with self.assertRaises(turns.TurnRefused) as refused:
            await turns.start(self.store, turns.Identity("cust-1"), body("hi", "nope"), body("hi")["aiConfig"])
        self.assertEqual((refused.exception.status, refused.exception.code), (403, "CONVERSATION_WRITE_FORBIDDEN"))
        self.assertEqual(self.started, [])

    async def test_a_prompt_the_store_has_no_row_for_is_refused_before_anything_is_written(self):
        seen = []

        class FullStore(turns.PortTurnStore):
            def has_room_for(self, item):
                seen.append(item)
                return False

        results = [{"toolCallId": "call-1", "name": "t", "content": "a long result"}]
        for request in (body("a long text", toolResults=results), body("a long text", toolResults=results, regenerateMessageId="gone")):
            with self.subTest(request.get("regenerateMessageId")), self.assertRaises(turns.TurnRefused) as refused:
                await turns.start(FullStore(self.storage), turns.Identity("cust-1"), request, request["aiConfig"])
            self.assertEqual((refused.exception.status, refused.exception.code), (400, "GENERATION_MESSAGE_TOO_LONG"))
            self.assertEqual((self.storage.rows, self.started), ({}, []))
        self.assertEqual(seen[0]["text"], "a long text")
        self.assertIn("a long result", seen[0]["toolResultsJson"])

    async def test_a_regenerated_reply_stores_no_prompt_so_its_size_doesnt_matter(self):
        first = await self._turn(body("hi"), [{"status": "completed", "run_id": "r1", "generated_response": "Hi"}], "r1")

        class FullStore(turns.PortTurnStore):
            def has_room_for(self, item):
                return False

        self.store = FullStore(self.storage)
        again = await self._turn(body("hi", first.conversation_id, regenerateMessageId=first.message_id),
                                 [{"status": "completed", "run_id": "r2", "generated_response": "Hey"}], "r2")
        self.assertEqual(again.message_id, first.message_id)

    async def test_a_regenerate_before_the_first_reply_is_stored_gets_an_id_of_its_own(self):
        first = await self._turn(body("hi"), [{"status": "completed", "run_id": "r1", "generated_response": "Hi"}], "r1")
        again = body("hi", first.conversation_id, regenerateMessageId=first.message_id)
        self.storage.delete_item("cust-1", "Message", {"messageId": first.response_message_id})
        self.store.add_pending_run("cust-1", first.conversation_id, first.pending_entry)
        second = await self._turn(again, [{"status": "completed", "run_id": "r2", "generated_response": "Hey"}], "r2")
        self.assertEqual(second.message_id, first.message_id)
        self.assertNotEqual(second.response_message_id, first.response_message_id)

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
    """A store whose reply write waits for `release`, or fails, as the writes after it can."""

    def __init__(self, storage):
        super().__init__(storage)
        self.release = threading.Event()
        self.release.set()
        self.fails = False
        self.touch_fails = False
        self.drops_that_fail = 0

    def touch_conversation(self, *args):
        if self.touch_fails:
            raise RuntimeError("the table is gone")
        super().touch_conversation(*args)

    def remove_pending_run(self, *args):
        if self.drops_that_fail:
            self.drops_that_fail -= 1
            raise RuntimeError("the table is gone")
        super().remove_pending_run(*args)

    def put_message(self, account_id, item, at=None):
        if item["role"] == "assistant":
            self.release.wait(10)
            if self.fails:
                raise RuntimeError("the table is gone")
        super().put_message(account_id, item, at)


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
        self.addCleanup(turns._unsaved.clear)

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
            self.assertEqual(frames[-1], self.NOT_SAVED % 2)
            self.count.assert_called_once_with("turn_done_unsaved_total", reason="late")
            saving = turns._finalizers["r1"]
            self.store.release.set()
            await saving
        self.assertEqual(self._message(started.response_message_id)["text"], "Hi")
        frames, saved = await self._frames(started)
        self.assertTrue(saved)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')

    async def test_a_reply_lost_after_its_stream_ended_is_counted(self):
        await self._running()
        self.store.release.clear()
        self.store.fails = True
        self.run.add("r1", self.END)
        with patch.object(turns, "SAVE_WAIT_SEC", 0.1), self.assertLogs(turns.logger, "WARNING") as logged:
            self.assertEqual([f async for f in turns.stream("r1")][-1], self.NOT_SAVED % 2)
            saving = turns._finalizers["r1"]
            self.store.release.set()
            await asyncio.gather(saving, return_exceptions=True)
        self.assertEqual([c.args[0] for c in self.count.call_args_list], ["turn_done_unsaved_total", "turn_reply_lost_total"])
        self.assertEqual([r.levelname for r in logged.records], ["WARNING", "ERROR"])
        self.assertEqual([f async for f in turns.stream("r1")][-1], self.NOT_SAVED % 2)

    async def test_a_saved_reply_ends_ok_while_its_usage_is_still_being_recorded(self):
        started = await self._running()
        recorded = threading.Event()
        self.addCleanup(recorded.set)
        self.run.add("r1", self.END)
        with patch.object(self.store, "add_usage", lambda *_: recorded.wait(10)), patch.object(turns, "SAVE_WAIT_SEC", 0.2):
            frames = [f async for f in turns.stream("r1")]
            self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
            self.assertIsNotNone(self._message(started.response_message_id))
            recorded.set()
            await turns._finalizers["r1"]
        self.count.assert_not_called()

    async def test_the_other_writes_of_turns_hold_no_reply_up(self):
        """A database that is silent for the usage of two replies takes both default threads."""
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=2))
        self.store.save_threads = ThreadPoolExecutor(max_workers=1)
        self.addCleanup(self.store.save_threads.shutdown)
        recorded = threading.Event()
        self.addCleanup(recorded.set)
        waiting = []

        def silent(*_):
            waiting.append(1)
            recorded.wait(10)

        started = [await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id=r)
                   for r in ("r1", "r2", "r3")]
        with patch.object(self.store, "add_usage", silent), patch.object(turns, "RATES_WAIT_SEC", 0.05), \
                patch.object(turns, "SAVE_WAIT_SEC", 2.0), self.assertLogs(turns.logger, "WARNING"):
            for run_id in ("r1", "r2"):
                self.run.add(run_id, self.END)
            async with asyncio.timeout(5):
                while len(waiting) < 2:
                    await asyncio.sleep(0.01)
            self.run.add("r3", self.END)
            frames = [f async for f in turns.stream("r3")]
            self.assertEqual(self._message(started[2].response_message_id)["text"], "Hi")
            self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
            recorded.set()
            await asyncio.gather(*turns._finalizers.values())

    async def test_a_turn_without_a_stream_gets_its_text_saved_or_not(self):
        started = await self._running()
        self.run.add("r1", self.END)
        result = await turns.finalized(self.store, started)
        self.assertEqual((result["text"], result["status"], result["saved"]), ("Hi", "ok", True))

        self.store.fails = True
        lost = await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id="r2")
        self.run.add("r2", [{"content": "Hi"}, {"usage": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}},
                            {"status": "completed", "run_id": "r2"}])
        with self.assertLogs(turns.logger, "ERROR"):
            result = await turns.finalized(self.store, lost)
        self.assertEqual((result["text"], result["usage"]["total_tokens"], result["saved"]), ("Hi", 4, False))
        self.assertEqual(await turns.finalized(self.store, lost), result)

    async def test_a_turn_without_a_stream_waits_for_its_save_no_longer_than_one_with(self):
        started = await self._running()
        self.store.release.clear()
        self.run.add("r1", self.END)
        with patch.object(turns, "SAVE_WAIT_SEC", 0.1), self.assertLogs(turns.logger, "WARNING"):
            result = await asyncio.wait_for(turns.finalized(self.store, started), 5)
            self.assertEqual((result["text"], result["saved"]), ("Hi", False))
            saving = turns._finalizers["r1"]
            self.store.release.set()
            await saving
        self.assertTrue((await turns.finalized(self.store, started))["saved"])

    async def test_a_turn_without_a_stream_that_cannot_be_followed_is_answered_too(self):
        started = await self._running()
        await self._reads_that_fail(2, (0.01,))
        result = await asyncio.wait_for(turns.finalized(self.store, started), 5)
        self.assertEqual((result["text"], result["status"], result["saved"]), ("", "interrupted", False))

    NOT_SAVED = ('{"t":"done","status":"error","m":"This response may not be saved. Copy it if you want to keep it: '
                 'it might not be here the next time you open this chat.","c":"TURN_REPLY_NOT_SAVED","s":%d}\n')

    async def _lost(self, events, run_id="r1", status=None):
        """A turn whose reply the store doesn't take: what started and its frames."""
        started = await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id=run_id)
        await asyncio.sleep(0.02)
        self.store.fails = True
        self.run.add(run_id, events)
        with patch.object(turns, "_status", AsyncMock(return_value=status and SimpleNamespace(status=status))), \
                self.assertLogs(turns.logger, "ERROR"):
            frames = [f async for f in turns.stream(run_id)]
        self.store.fails = False
        return started, frames

    async def test_a_reply_that_cannot_be_saved_ends_with_an_error_of_its_own_after_its_text(self):
        started, frames = await self._lost(self.END)
        self.assertIn('{"t":"c","v":"Hi","s":1}\n', frames)
        self.assertEqual(frames[-1], self.NOT_SAVED % 2)
        self.assertNotIn('"t":"err"', "".join(frames))
        self.assertEqual([c.args[0] for c in self.count.call_args_list], ["turn_reply_lost_total", "turn_done_unsaved_total"])
        self.assertIsNone(self._message(started.response_message_id))
        self.assertIsNone(self._conversation(started.conversation_id).get("lastReplyAt"))

    async def test_a_reload_after_it_shows_no_reply_still_being_written(self):
        started, _ = await self._lost(self.END)
        self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [])

    async def test_its_usage_counts(self):
        await self._lost([{"content": "Hi"}, {"usage": {"input_tokens": 1_000_000, "output_tokens": 0, "total_tokens": 1_000_000}},
                          {"status": "completed", "run_id": "r1"}])
        usage = [r for (_, table, _), r in self.storage.rows.items() if table == "CustomerAIUsage"]
        self.assertEqual([(r["requestCount"], r["inputTokens"]) for r in usage], [(1, 1_000_000)])

    async def test_whoever_comes_back_to_it_hears_the_same(self):
        await self._lost(self.END)
        await asyncio.sleep(0)
        self.assertEqual(turns._finalizers, {})
        for from_seq in (0, 1):
            frames = [f async for f in turns.stream("r1", from_seq)]
            self.assertEqual(frames[-1], (self.NOT_SAVED % 2), from_seq)

    async def test_only_the_newest_lost_replies_are_remembered(self):
        with patch.object(turns, "MAX_UNSAVED", 1):
            await self._lost(self.END)
            await self._lost(self.END, "r2")
        self.assertEqual(list(turns._unsaved), ["r2"])

    async def test_a_reply_asked_for_again_is_saved_in_its_place(self):
        first, _ = await self._lost(self.END)
        again = await turns.start(self.store, turns.Identity("cust-1"),
                                  body("hi", first.conversation_id, regenerateMessageId=first.message_id), body("hi")["aiConfig"], run_id="r2")
        self.run.add("r2", self.END)
        frames, saved = await self._frames(again, "r2")
        self.assertTrue(saved)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.assertEqual((again.message_id, again.response_message_id), (first.message_id, first.response_message_id))
        self.assertEqual(sorted(m["role"] for m in self.storage.conversation_messages("cust-1", first.conversation_id)), ["assistant", "user"])

    async def test_a_stopped_or_interrupted_reply_that_cannot_be_saved_says_so_too(self):
        for run_id, status in (("r1", "CANCELLED"), ("r2", "ERROR")):
            with self.subTest(status):
                _, frames = await self._lost(self.END[:1], run_id, status)
                self.assertEqual(frames[-1], self.NOT_SAVED % 1)

    async def test_a_run_that_failed_says_its_own_error_saved_or_not(self):
        _, frames = await self._lost([{"status": "error", "run_id": "r1", "error": "Slow down", "error_type": "rate_limit", "code": "TURN_RATE_LIMIT"}])
        self.assertIn('"c":"TURN_RATE_LIMIT"', frames[-1])

    async def test_a_reply_dropped_with_its_deleted_conversation_ends_ok(self):
        started = await self._running()
        conversations.delete(self.storage, "cust-1", started.conversation_id)
        self.run.add("r1", self.END)
        frames = [f async for f in turns.stream("r1")]
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.count.assert_not_called()

    async def test_nothing_after_the_save_makes_a_saved_reply_look_lost(self):
        self.store.touch_fails, self.store.drops_that_fail = True, 1
        started = await self._running()
        self.run.add("r1", self.END)
        with patch.object(turns, "PENDING_RETRY_SEC", (60,)), self.assertLogs(turns.logger, "WARNING"):
            frames = [f async for f in turns.stream("r1")]
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.count.assert_not_called()
        self.assertEqual(self._message(started.response_message_id)["text"], "Hi")

    async def test_a_pending_run_the_store_keeps_is_dropped_later(self):
        self.store.drops_that_fail = 2
        with patch.object(turns, "PENDING_RETRY_SEC", (0.01, 0.01, 60)):
            started, frames = await self._lost(self.END)
            self.assertEqual(frames[-1], self.NOT_SAVED % 2)
            self.assertEqual(len(self._conversation(started.conversation_id)["pendingRuns"]), 1)
            await asyncio.wait_for(asyncio.gather(*turns._dropping), 5)
        self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [])
        await asyncio.sleep(0)
        self.assertEqual(turns._dropping, set())

    async def test_a_reply_has_the_time_of_its_runs_last_event_however_late_that_is_read(self):
        ended = time.time() - 60
        cut_off = SimpleNamespace(status="CANCELLED", completed_at=(ended + 5) * 1000)
        for name, events, status, at in (("ended", self.END, None, ended), ("cancelled", self.END[:1], cut_off, ended), ("silent", [], cut_off, ended + 5)):
            with self.subTest(name), patch.object(turns, "_status", AsyncMock(return_value=status)):
                started = await turns.start(self.store, turns.Identity("cust-1"), body(name), body("")["aiConfig"], run_id=name)
                self.run.add(name, events, at=ended)
                await turns._finalizers[name]
                self.assertEqual(self._message(started.response_message_id)["createdAt"], turns.iso(at))

    async def test_a_reply_and_its_question_have_the_clouds_time_on_a_machine_whose_clock_is_wrong(self):
        for off in (3600.0, -3600.0):
            with self.subTest(off), patch.dict(ports._installed, {"clock": SimpleNamespace(ahead_s=lambda: off)}):
                run, ended = f"off{off}", time.time()
                started = await turns.start(self.store, turns.Identity("cust-1"), body(run), body("")["aiConfig"], run_id=run)
                self.run.add(run, self.END, at=ended)
                await turns._finalizers[run]
                question, reply = (datetime.datetime.fromisoformat(self._message(message_id)["createdAt"]).timestamp()
                                   for message_id in (started.message_id, started.response_message_id))
                self.assertAlmostEqual(question, ended + off, delta=30)
                self.assertAlmostEqual(reply, ended + off, places=3)

    async def test_a_reply_that_is_read_late_leaves_a_newer_one_with_its_id_and_is_not_lost(self):
        heard = []
        with patch.object(turns, "turn_finished", [lambda turn, _outcome: heard.append(turn.run_id)]), patch.object(turns, "POLL_SEC", 0.01):
            older = await self._running()
            newer = await turns.start(self.store, turns.Identity("cust-1"), body("hi", older.conversation_id), body("")["aiConfig"], run_id="r2")
            self.assertEqual(newer.response_message_id, older.response_message_id)
            self.run.add("r2", [{"content": "Newer"}, {"status": "completed", "run_id": "r2"}])
            await turns._finalizers["r2"]
            self.run.add("r1", self.END, at=time.time() - 60)
            frames, _ = await self._frames(older)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.assertEqual(self._message(older.response_message_id)["text"], "Newer")
        self.count.assert_not_called()
        self.assertEqual(heard, ["r2"])

    async def _reads_that_fail(self, times, pauses):
        """Lets the finalizer's next `times` reads of the run's events fail, with `pauses` between its tries."""
        failing = patch("run_events.read_since", AsyncMock(side_effect=RuntimeError("the database is away")))
        for p in (patch.object(turns, "READ_RETRY_SEC", pauses), patch.object(turns, "POLL_SEC", 0.01)):
            p.start()
            self.addCleanup(p.stop)
        with self.assertLogs(turns.logger, "WARNING"):
            read = failing.start()
            try:
                async with asyncio.timeout(5):
                    while read.await_count < times:
                        await asyncio.sleep(0.005)
            finally:
                failing.stop()

    async def test_a_read_of_the_runs_events_that_fails_is_repeated(self):
        started = await self._running()
        await self._reads_that_fail(2, (0.01, 0.01, 0.01))
        self.run.add("r1", self.END)
        frames, saved = await self._frames(started)
        self.assertTrue(saved)
        self.assertEqual(frames[-1], '{"t":"done","status":"ok","s":2}\n')
        self.assertEqual(self._message(started.response_message_id)["text"], "Hi")

    async def test_the_listener_wakes_a_read_that_waits_to_be_repeated(self):
        started = await self._running()
        await self._reads_that_fail(1, (60,))
        self.run.add("r1", self.END)
        _, saved = await self._frames(started)
        self.assertTrue(saved)

    async def test_a_run_whose_events_stay_unreadable_ends_with_a_reply_that_is_not_saved(self):
        started = await self._running()
        saving = turns._finalizers["r1"]
        await self._reads_that_fail(2, (0.01,))
        with self.assertRaises(turns.ReplyNotSaved):
            await asyncio.wait_for(saving, 5)
        self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [])
        self.run.add("r1", self.END)
        frames = [f async for f in turns.stream("r1")]
        self.assertEqual(frames[-1], self.NOT_SAVED % 2)

    async def test_one_whose_row_keeps_the_reply_stays_due_and_is_saved_when_it_is_taken_up(self):
        """The runs' database was away for longer than its events are asked for: they are all still there."""
        with patch("runs.note_reply", AsyncMock()) as noted, patch("runs.START_WAIT_SEC", 1):
            started = await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id="r1", keeper="m1")
            await asyncio.sleep(0.02)
            saving = turns._finalizers["r1"]
            await self._reads_that_fail(2, (0.01,))
            with self.assertRaises(turns.ReplyNotSaved):
                await asyncio.wait_for(saving, 5)
            await asyncio.sleep(0)
            noted.assert_not_called()
            self.assertNotIn("turn_reply_lost_total", [c.args[0] for c in self.count.call_args_list])
            self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [started.pending_entry])

            self.run.add("r1", self.END)
            again = turns.Turn.of_record("r1", started.record("m1"))
            await turns.finalize_in_background(self.store, again)
            noted.assert_awaited_once_with("r1", "saved")
        self.assertEqual(self._message(started.response_message_id)["text"], "Hi")
        self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [])
        self.assertEqual([f async for f in turns.stream("r1")][-1], '{"t":"done","status":"ok","s":2}\n')

    async def test_a_save_the_process_ends_is_neither_lost_nor_let_go(self):
        started = await self._running()
        saving = turns._finalizers["r1"]
        saving.cancel()
        await asyncio.gather(saving, return_exceptions=True)
        self.assertEqual(turns._unsaved, {})
        self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [started.pending_entry])

    async def test_a_lost_reply_says_so_while_its_usage_is_still_being_recorded(self):
        await self._running()
        recorded = threading.Event()
        self.addCleanup(recorded.set)
        self.store.fails = True
        self.run.add("r1", self.END)
        with patch.object(self.store, "add_usage", lambda *_: recorded.wait(10)), patch.object(turns, "SAVE_WAIT_SEC", 0.2), \
                self.assertLogs(turns.logger, "ERROR"):
            frames = [f async for f in turns.stream("r1")]
            self.assertEqual(frames[-1], self.NOT_SAVED % 2)
            self.count.assert_any_call("turn_done_unsaved_total", reason="failed")
            recorded.set()
            await asyncio.gather(turns._finalizers["r1"], return_exceptions=True)

    async def test_prices_that_do_not_come_hold_nothing_up_and_the_bundled_ones_count(self):
        came = threading.Event()
        self.addCleanup(came.set)

        def slow(vendor, model):
            came.wait(10)
            return {"input": 1000.0, "output": 1000.0}

        request = body("hi")
        with patch.object(turns, "RATES_WAIT_SEC", 0.05), patch.object(turns.cost, "bundled_rates", rates), \
                self.assertLogs(turns.logger, "WARNING"):
            started = await turns.start(self.store, turns.Identity("cust-1"), request, request["aiConfig"], run_id="r1", rates=slow)
            self.run.add("r1", [{"content": "Hi"}, {"usage": {"input_tokens": 1_000_000, "output_tokens": 0, "total_tokens": 1_000_000}},
                                {"status": "completed", "run_id": "r1"}])
            _, saved = await asyncio.wait_for(self._frames(started), 5)
        self.assertTrue(saved)
        self.assertEqual(self._message(started.response_message_id)["costUsd"], 1.0)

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


class AwayStore(turns.PortTurnStore):
    """A store that takes no reply while it is `away` (seconds on the test's clock) or while `away_for` names the reply's conversation."""

    def __init__(self, storage):
        super().__init__(storage)
        self.away, self.away_for = 0.0, set()
        self.now = 0.0
        self.took = 0.0
        self.asked = []

    def put_message(self, account_id, item, at=None):
        if item["role"] == "assistant":
            self.asked.append((self.now, item, at))
            self.now += self.took
            if self.now < self.away or item["conversationId"] in self.away_for:
                raise turns.StoreAway()
        super().put_message(account_id, item, at)


class LongSaveTest(EngineTurnCase):
    """A finished reply is tried for as long as a database is usually away, and no longer; what waits has a limit (UA-886)."""

    END = DoneAfterTheSaveTest.END

    def setUp(self):
        super().setUp()
        self.store = AwayStore(self.storage)
        self.addCleanup(turns._unsaved.clear)

    async def _saved(self, away, took=0.0, pause=max):
        """Whether a reply is saved, and after how many seconds of a clock of its own, by a store that is away for `away`."""
        self.store.away, self.store.took, self.store.now, self.store.asked = away, took, 0.0, []
        item = {"messageId": "m", "conversationId": "c", "role": "assistant", "text": "Hi"}
        self.storage.put_item("cust-1", "Conversation", {"conversationId": "c"})
        turn = turns.Turn("r", "cust-1", "c", "q", "m", "OPENAI", "x", "REACT_APP", None, ended_at="2026-12-28T10:00:00Z")

        async def sleep(seconds):
            self.store.now += seconds

        with patch.object(turns, "time", SimpleNamespace(monotonic=lambda: self.store.now)), \
                patch.object(turns.random, "uniform", lambda *ends: pause(ends)), patch.object(turns.asyncio, "sleep", sleep):
            try:
                await turns._save(self.store, turn, item)
                return True, self.store.now
            except turns.StoreAway:
                return False, self.store.now

    async def test_a_reply_outlasts_a_database_that_is_away_for_two_minutes(self):
        for took in (0.005, 1.4):
            for away in (3, 31, 60, 110):
                for pause in (min, max):
                    with self.subTest(took=took, away=away, pause=pause.__name__):
                        saved, seconds = await self._saved(away, took, pause)
                        self.assertTrue(saved)
                        self.assertLess(seconds, away + 2 * 1.4 + turns.SAVE_PAUSE_MAX_SEC)
                        self.assertEqual({at for _, _, at in self.store.asked}, {"2026-12-28T10:00:00Z"})
                        self.assertEqual(len({id(item) for _, item, _ in self.store.asked}), 1)
        saved, seconds = await self._saved(10_000, 1.4)
        self.assertFalse(saved)
        self.assertGreater(seconds, 115)
        self.assertLess(seconds, turns.REPLY_SAVE_SEC + 2 * 1.4)

    async def test_the_replies_that_wait_have_a_limit_and_one_beyond_it_waits_as_long_as_its_stream(self):
        with patch.object(turns, "_waiting", {"others": turns.MAX_WAITING_BYTES - turns.LEAST_WAITING_BYTES + 1}):
            saved, seconds = await self._saved(60, 1.4)
            self.assertFalse(saved)
            self.assertLess(seconds, turns.SAVE_WAIT_SEC + 2 * 1.4)
            self.assertTrue((await self._saved(3, 1.4))[0])
            self.assertEqual(list(turns._waiting), ["others"])
        with patch.object(turns, "_waiting", {"others": turns.MAX_WAITING_BYTES - turns.LEAST_WAITING_BYTES}):
            self.assertTrue((await self._saved(60, 1.4))[0])
            self.assertEqual(list(turns._waiting), ["others"])

    async def test_a_reply_that_waits_counts_with_the_memory_it_takes(self):
        self.store.away_for = {"c"}
        turn = turns.Turn("r", "cust-1", "c", "q", "m", "OPENAI", "x", "REACT_APP", None, ended_at="2026-12-28T10:00:00Z")
        for text, least in (("Hi", turns.LEAST_WAITING_BYTES), ("x" * 300_000, 300_000), ("\U0001f600" * 100_000, 400_000)):
            saving = asyncio.create_task(turns._save(self.store, turn, {"messageId": "m", "conversationId": "c", "role": "assistant", "text": text}))
            await asyncio.sleep(0.05)
            self.assertGreaterEqual(turns._waiting["r"], least)
            self.assertLess(turns._waiting["r"], least + 2000)
            saving.cancel()
            await asyncio.gather(saving, return_exceptions=True)
            self.assertEqual(turns._waiting, {})

    async def test_a_reply_that_waits_holds_no_other_up(self):
        """Not even with one thread for them all."""
        self.store.save_threads = ThreadPoolExecutor(max_workers=1)
        self.addCleanup(self.store.save_threads.shutdown)
        waits, goes = [await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id=r) for r in ("r1", "r2")]
        self.store.away_for = {waits.conversation_id}
        with patch.object(turns, "SAVE_WAIT_SEC", 0.2), self.assertLogs(turns.logger, "WARNING"):
            self.run.add("r1", self.END)
            self.assertIn("TURN_REPLY_NOT_SAVED", [f async for f in turns.stream("r1")][-1])
        self.run.add("r2", self.END)
        self.assertEqual([f async for f in turns.stream("r2")][-1], '{"t":"done","status":"ok","s":2}\n')
        self.assertIn("r1", turns._waiting)
        self.assertIsNotNone(self._message(goes.response_message_id))
        self.store.away_for = set()
        await asyncio.wait_for(turns._finalizers["r1"], 5)
        self.assertEqual(self._message(waits.response_message_id)["text"], "Hi")


class StopTest(EngineTurnCase):
    """A host that stops waits for the replies whose run has ended (UA-886)."""

    END = DoneAfterTheSaveTest.END

    def setUp(self):
        super().setUp()
        self.store = SlowStore(self.storage)
        self.addCleanup(self.store.release.set)
        self.addCleanup(turns._unsaved.clear)

    async def _started(self, run_id):
        started = await turns.start(self.store, turns.Identity("cust-1"), body("hi"), body("hi")["aiConfig"], run_id=run_id)
        self.addCleanup(lambda: run_id in turns._finalizers and turns._finalizers[run_id].cancel())
        await asyncio.sleep(0.02)
        return started

    async def test_with_nothing_to_save_it_goes_at_once(self):
        with patch.object(turns, "POLL_SEC", 60):
            self.assertTrue(await asyncio.wait_for(turns.replies_stored(60), 1))

    async def test_it_waits_for_a_reply_that_is_being_saved_and_for_no_run_that_goes_on(self):
        started, _ = await self._started("r1"), await self._started("r2")
        self.store.release.clear()
        self.run.add("r1", self.END)
        await asyncio.wait_for(started.followed.wait(), 5)
        stopping = asyncio.create_task(turns.replies_stored(60))
        await asyncio.sleep(0.5)
        self.assertFalse(stopping.done())
        self.store.release.set()
        self.assertTrue(await asyncio.wait_for(stopping, 5))
        self.assertEqual(self._message(started.response_message_id)["text"], "Hi")
        self.assertEqual(self._conversation(started.conversation_id)["pendingRuns"], [])
        self.assertEqual(list(turns._finalizers), ["r2"])

    async def test_it_sees_a_run_that_has_just_ended(self):
        with patch.object(turns, "POLL_SEC", 0.2):
            started = await self._started("r1")
            self.store.release.clear()
            self.run.add("r1", self.END)
            stopping = asyncio.create_task(turns.replies_stored(60))
            await asyncio.sleep(0.5)
            self.assertFalse(stopping.done())
            self.store.release.set()
            self.assertTrue(await asyncio.wait_for(stopping, 5))
        self.assertIsNotNone(self._message(started.response_message_id))

    async def test_it_ends_in_time_with_a_reply_that_is_not_saved(self):
        started = await self._started("r1")
        self.store.release.clear()
        self.run.add("r1", self.END)
        await asyncio.wait_for(started.followed.wait(), 5)
        with self.assertLogs(turns.logger, "ERROR"):
            self.assertFalse(await asyncio.wait_for(turns.replies_stored(0.3), 5))


@unittest.skipUnless(TURN_MESSAGES.is_file(), "the proxy's sources aren't packaged with the engine")
class SharedMessageTest(unittest.TestCase):
    def test_the_messages_of_a_model_that_failed_beside_others_are_the_proxys(self):
        texts = "".join(path.read_text() for path in TURN_MESSAGES.parent.glob("*Message.kt"))
        for code, english in results.ENGLISH.items():
            self.assertIn(f'    {code}("{english}")', texts)

    def test_the_message_of_a_lost_reply_is_the_proxys(self):
        self.assertIn(f'{turns.REPLY_NOT_SAVED["code"]}("{turns.REPLY_NOT_SAVED["message"]}")', TURN_MESSAGES.read_text())


if __name__ == "__main__":
    unittest.main()
