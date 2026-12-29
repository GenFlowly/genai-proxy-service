"""A reply doesn't wait for a database that is far away (event_writer), and what a reader of run_events sees stays as it is.

The table tests need a throwaway Postgres in CODING_TEST_DATABASE_URL, as tests/test_coding_jobs.py says.
"""
import asyncio
import contextlib
import json
import os
import pickle
import time
import traceback
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import anyio
from dbos._error import DBOSWorkflowCancelledError
from psycopg.errors import UniqueViolation

import event_writer
import run_events
import runs
from ports.durability import EventsNotStored
from activity import schema
from turn_semantics.frames import chunks_of_event

DB_URL = os.getenv("CODING_TEST_DATABASE_URL")
_FAR = 0.09  # seconds that a statement takes to a database in another region


class _Database:
    """run_events whose every statement takes `seconds`; `writes` has each one's events."""

    def __init__(self, seconds: float = 0.0):
        self.seconds, self.writes, self.ended, self.error = seconds, [], 0, None
        self.gate = asyncio.Event()
        self.gate.set()

    async def append(self, _run_id, events, terminal=False):
        self.writes.append(([json.loads(e) for e in events], terminal))
        await asyncio.sleep(self.seconds)
        await asyncio.wait_for(self.gate.wait(), 5)
        if self.error is not None:
            raise self.error
        self.ended += 1
        return sum(len(events) for events, _ in self.writes)

    async def publish(self, run_id, event, terminal=False):
        return await self.append(run_id, [json.dumps(event)], terminal)

    @property
    def events(self):
        return [event for events, _ in self.writes for event in events]

    def installed(self):
        return patch.multiple(run_events, append=self.append, publish=self.publish)


def _text(events):
    return "".join(e["content"] for e in events if "content" in e)


class EventWriterTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.database = _Database()
        installed = self.database.installed()
        installed.start()
        self.addCleanup(installed.stop)

    async def test_text_comes_together_while_a_write_is_under_way_and_everything_else_stays_as_it_is_in_order(self):
        others = [{"activity": {"type": schema.STEP_WRITING, "id": "s1"}}, {"content_reset": True},
                  {"web_sources": [{"index": 1}]}, {"usage": {"total_tokens": 3}}, {"error": "x", "content": "both"}]
        self.database.gate.clear()
        async with event_writer.events_of("r") as events:
            await events.publish({"content": "a"})
            for other in others:
                for piece in ("b", "", "c"):
                    await events.publish({"content": piece})
                await events.publish(other)
            self.assertEqual(self.database.events, [{"content": "a"}], "the first is written at once")
            self.database.gate.set()

        self.assertEqual([len(written) for written, _ in self.database.writes], [1, 10])
        self.assertEqual(self.database.writes[1][0], [e for other in others for e in ({"content": "bc"}, other)])
        self.assertEqual([chunks_of_event(e) for e in self.database.events[:2]],
                         [[{"kind": "content", "text": "a"}], [{"kind": "content", "text": "bc"}]])

    async def test_an_event_is_written_as_it_was_when_it_was_published(self):
        self.database.gate.clear()
        sources = [{"index": 1}]
        async with event_writer.events_of("r") as events:
            await events.publish({"content": "a"})
            await events.publish({"web_sources": sources})
            sources.append({"index": 2})
            self.database.gate.set()
        self.assertEqual(self.database.events[-1], {"web_sources": [{"index": 1}]})

    async def test_the_last_event_a_question_and_a_steps_end_wait_until_everything_is_written(self):
        waiting = [({"activity": {"type": schema.STEP_END, "id": "s"}}, False), ({"awaiting_input": {"type": "x"}}, False),
                   ({"status": "completed"}, True)]
        async with event_writer.events_of("r") as events:
            for event, terminal in waiting:
                with self.subTest(event):
                    self.database.gate.clear()
                    for piece in "abc":
                        await events.publish({"content": piece})
                    published = asyncio.create_task(events.publish(event, terminal=terminal))
                    await asyncio.sleep(0.02)
                    self.assertFalse(published.done())
                    self.database.gate.set()
                    await published
                    self.assertEqual(self.database.events[-1], event)
                    self.assertEqual(self.database.ended, len(self.database.writes))
        self.assertEqual([terminal for _, terminal in self.database.writes], [False] * (len(self.database.writes) - 1) + [True])

    async def test_a_run_waits_when_it_holds_as_much_as_it_may(self):
        self.database.gate.clear()
        most = 0
        with patch.object(event_writer, "MAX_HELD_CHARS", 1_000):
            async def produce():
                nonlocal most
                async with event_writer.events_of("r") as events:
                    for n in range(300):
                        most = max(most, events._chars)
                        await events.publish({"content": "x" * 50} if n % 2 else {"web_sources": ["y" * 50]})

            producing = asyncio.create_task(produce())
            await asyncio.sleep(0.05)
            held = most
            self.assertFalse(producing.done())
            self.database.gate.set()
            await producing
        self.assertLessEqual(held, 1_100)
        self.assertLessEqual(most, 1_100)
        self.assertEqual(len(_text(self.database.events)), 150 * 50)
        self.assertEqual(sum("web_sources" in e for e in self.database.events), 150)

    async def test_no_text_event_grows_without_end(self):
        self.database.gate.clear()
        async with event_writer.events_of("r") as events:
            for _ in range(100):
                await events.publish({"content": "x" * 1_000})
            self.database.gate.set()
        self.assertEqual(len(_text(self.database.events)), 100_000)
        self.assertLessEqual(max(len(e["content"]) for e in self.database.events), event_writer.MAX_TEXT_CHARS + 1_000)

    async def test_what_a_write_raises_ends_the_run(self):
        self.database.error = RuntimeError("the database is away")
        taken = 0
        with self.assertRaisesRegex(RuntimeError, "the database is away"), self.assertLogs(event_writer.logger, "WARNING"):
            async with event_writer.events_of("r") as events:
                for n in range(100):
                    await events.publish({"content": "a"})
                    taken = n
        self.assertLess(taken, 5)
        self.assertEqual(len(self.database.writes), 1)

        with self.assertRaisesRegex(RuntimeError, "the database is away"), self.assertLogs(event_writer.logger, "WARNING"):
            async with event_writer.events_of("r") as events:
                await events.publish({"status": "completed"}, terminal=True)

    async def test_what_came_before_a_failure_is_written(self):
        with self.assertRaisesRegex(ValueError, "the graph"):
            async with event_writer.events_of("r") as events:
                self.database.gate.clear()
                for piece in "abc":
                    await events.publish({"content": piece})
                asyncio.get_running_loop().call_later(0.01, self.database.gate.set)
                raise ValueError("the graph")
        self.assertEqual(_text(self.database.events), "abc")

    async def test_nothing_more_is_written_of_a_run_that_is_stopped(self):
        for error in (DBOSWorkflowCancelledError("stopped"), asyncio.CancelledError()):
            with self.subTest(type(error).__name__):
                self.database.gate.clear()
                self.database.writes, self.database.ended = [], 0
                asyncio.get_running_loop().call_later(0.01, self.database.gate.set)
                with self.assertRaises(type(error)):
                    async with event_writer.events_of("r") as events:
                        for piece in "abc":
                            await events.publish({"content": piece})
                        raise error
                self.assertFalse([t for t in asyncio.all_tasks() if t.get_name().startswith("run-events-")])
                await asyncio.sleep(0.03)
                self.assertEqual(self.database.events, [{"content": "a"}])

    async def test_a_run_that_is_stopped_from_outside_writes_nothing_more_and_ends_as_cancelled(self):
        self.database.gate.clear()
        async with contextlib.AsyncExitStack() as stack:
            events = await stack.enter_async_context(event_writer.events_of("r"))
            for piece in "abc":
                await events.publish({"content": piece})
            stopped = asyncio.create_task(event_writer.stop("r"))
            await asyncio.sleep(0.02)
            self.assertFalse(stopped.done(), "the write under way comes first")
            self.database.gate.set()
            await stopped
            self.assertEqual((self.database.ended, self.database.events), (1, [{"content": "a"}]))
            for goes_on in (events.publish({"content": "d"}), events.written()):
                with self.assertRaises(DBOSWorkflowCancelledError):
                    await goes_on
            stack.pop_all()
        self.assertEqual(self.database.events, [{"content": "a"}])
        event_writer._writers.clear()
        await event_writer.stop("r")

    async def test_a_cancel_during_the_last_writes_leaves_no_write_behind(self):
        self.database.gate.clear()

        async def run(error):
            async with event_writer.events_of("r") as events:
                await events.publish({"content": "a"})
                await events.publish({"content": "b"})
                if error is not None:
                    raise error

        for error in (ValueError("the graph"), None):
            with self.subTest(error):
                self.database.writes = []
                running = asyncio.create_task(run(error))
                await asyncio.sleep(0.02)
                running.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await running
                self.assertFalse([t for t in asyncio.all_tasks() if t.get_name().startswith("run-events-")])
                self.assertEqual(self.database.events, [{"content": "a"}])
                self.assertFalse(event_writer._writers)

    async def test_a_stopped_run_waits_for_a_silent_database_only_so_long(self):
        self.database.gate.clear()
        begun = time.monotonic()
        with patch.object(event_writer, "LAST_WRITE_SEC", 0.05), self.assertRaises(DBOSWorkflowCancelledError):
            async with event_writer.events_of("r") as events:
                await events.publish({"content": "a"})
                raise DBOSWorkflowCancelledError("stopped")
        self.assertLess(time.monotonic() - begun, 2)
        await asyncio.sleep(0)
        self.assertFalse([t for t in asyncio.all_tasks() if t.get_name().startswith("run-events-")])

    async def test_a_line_about_a_write_that_failed_has_nothing_of_the_events(self):
        for error, told in ((EventsNotStored("UntranslatableCharacter", "22P05"), "UntranslatableCharacter, SQLSTATE 22P05"),
                            (RuntimeError("row: private words"), "RuntimeError")):
            self.database.error = error
            with self.assertLogs(event_writer.logger, "WARNING") as logged, self.assertRaises(type(error)):
                async with event_writer.events_of("r") as events:
                    await events.publish({"status": "completed"}, terminal=True)
            self.assertEqual([(r.getMessage(), r.exc_info) for r in logged.records], [(f"Run r: its last events can't be written: {told}", None)])

    async def test_how_long_a_write_takes_and_how_many_pieces_it_has_is_measured(self):
        with patch.object(event_writer, "observe") as observe:
            async with event_writer.events_of("r") as events:
                self.database.gate.clear()
                for piece in "abcd":
                    await events.publish({"content": piece})
                self.database.gate.set()
        self.assertEqual([c.args[1] for c in observe.call_args_list if c.args[0] == "run_event_write_pieces"], [1, 3])
        self.assertEqual(sum(c.args[0] == "run_event_write_duration_seconds" for c in observe.call_args_list), 2)


class _ModelGraph:
    """A model that streams `pieces` pieces, one every `every` seconds."""

    def __init__(self, pieces: int, every: float, ends: bool = True):
        self.pieces, self.every, self.ends = pieces, every, ends

    async def astream_events(self, state, config=None, version=None):
        meta = {"langgraph_node": "n"}
        yield {"event": "on_chain_start", "name": "n", "metadata": meta, "data": {}}
        for n in range(self.pieces):
            await asyncio.sleep(self.every)
            yield {"event": "on_chat_model_stream", "name": "m", "metadata": meta,
                   "data": {"chunk": SimpleNamespace(content=f"{n} ")}}
        if self.ends:
            yield {"event": "on_chain_end", "name": "n", "metadata": meta, "data": {"output": {}}}

    async def aget_state(self, _config):
        return SimpleNamespace(interrupts=[], tasks=[], values={"generated_response": "all", "usage": {}})


class ReplySpeedTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, graph, database, **patched):
        def resolve(*_args, **_kwargs):
            return graph, {"n": "RESPONSE_GENERATOR"}, {"n": "Gen"}, {"n": {}}, {"n"}, 10

        async def none_yet(_run_id):
            return 0

        with database.installed(), patch.object(run_events, "latest_seq", none_yet), \
                patch.object(runs, "_resolve_durable_graph", resolve), \
                patch.object(runs.durable_runtime, "get_checkpointer", lambda: object()), \
                patch.object(runs.allocator, "release_soon"), \
                patch.multiple(runs, **patched) if patched else contextlib.nullcontext():
            await asyncio.wait_for(runs._run_agent_graph("run_x", {
                "customer_id": "CU1", "client": "test", "data_type": "conversation", "raw_data": {"query_data": "hi"},
                "llm_provider": "openai", "agentic": True}), 20)

    async def test_a_reply_of_800_pieces_takes_as_long_as_the_model_not_800_writes(self):
        database = _Database(_FAR)
        begun = time.monotonic()
        await self._run(_ModelGraph(800, 0.002), database)
        took = time.monotonic() - begun

        self.assertEqual(_text(database.events), "".join(f"{n} " for n in range(800)))
        self.assertLess(took, 8)
        self.assertLess(len(database.writes), 80)
        self.assertEqual(database.events[0], {"run_began": True})
        self.assertEqual([terminal for _, terminal in database.writes].count(True), 1)
        self.assertTrue(database.writes[-1][1])

    async def test_everything_is_written_before_the_runner_of_a_coding_step_starts_to_write(self):
        database, waits = _Database(0.02), []

        async def pending(_graph, _cfg):
            return [] if waits else [{"type": runs.coding_agent.INTERRUPT_TYPE, "job": "j"}]

        async def runner(_ask):
            waits.append((_text(database.events), database.ended == len(database.writes)))
            return {"coding_job": "j", "status": "completed"}

        await self._run(_ModelGraph(5, 0, ends=False), database, _pending_interrupts=pending, _wait_for_coding_job=runner)
        self.assertEqual(waits, [("0 1 2 3 4 ", True)])


class CancelledReaderTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_reader_that_goes_leaves_no_connection_in_the_middle_of_a_statement(self):
        statements, begun, go_on = [], asyncio.Event(), asyncio.Event()

        class Cursor:
            async def fetchone(self):
                return {"s": 0, "waiting": False, "seq": 1, "at": 0, "age_ms": 0, "paused": False}

            async def fetchall(self):
                return [{"seq": 1}]

        class Connection:
            async def execute(self, *_args):
                statements.append("begun")
                begun.set()
                await asyncio.wait_for(go_on.wait(), 5)
                statements[-1] = "ended"
                return Cursor()

        class Pool:
            @contextlib.asynccontextmanager
            async def connection(self):
                yield Connection()

        with patch.object(run_events, "_pool", Pool()):
            for call in (run_events.read_since, run_events.elapsed_ms, run_events.awaiting_input, run_events.latest_seq,
                         run_events.delete_run, lambda run_id: run_events.publish(run_id, {})):
                statements.clear()
                begun.clear()
                go_on.clear()
                reader = asyncio.create_task(call("r"))
                await asyncio.wait_for(begun.wait(), 5)
                reader.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await reader
                self.assertEqual(statements, ["begun"], "the reader left at once")
                go_on.set()
                await asyncio.wait(set(run_events._calls), timeout=5)
                self.assertEqual(set(statements), {"ended"})
                await asyncio.sleep(0)
                self.assertFalse(run_events._calls)


class SameNumberTest(unittest.IsolatedAsyncioTestCase):
    """Another writer took the number first."""

    async def test_a_write_is_tried_again_after_a_pause_that_no_two_writers_share(self):
        pauses, insert = [], AsyncMock(side_effect=[UniqueViolation()] * 6 + [9])

        def uniform(least, most):
            pauses.append((least, most))
            return 0

        with patch.object(run_events, "_insert", insert), patch.object(run_events.random, "uniform", uniform):
            self.assertEqual(await run_events.append("r", ['{"n": 1}']), 9)
        self.assertEqual(pauses, [(0, 0.01), (0, 0.02), (0, 0.04), (0, 0.08), (0, 0.16), (0, 0.2)])

    async def test_a_number_that_is_always_taken_ends_the_run(self):
        with patch.object(run_events, "_insert", AsyncMock(side_effect=UniqueViolation())) as insert, \
                patch.object(run_events.random, "uniform", return_value=0), self.assertRaises(EventsNotStored) as raised:
            await run_events.append("r", ['{"n": 1}'])
        self.assertEqual((insert.await_count, raised.exception.sqlstate), (run_events._PUBLISH_ATTEMPTS, "23505"))


@unittest.skipUnless(DB_URL, "set CODING_TEST_DATABASE_URL to a throwaway Postgres")
class RunEventsTableTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from psycopg.rows import dict_row
        from psycopg_pool import AsyncConnectionPool

        self.pool = AsyncConnectionPool(conninfo=DB_URL, min_size=1, max_size=4, open=False,
                                        kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row})
        await self.pool.open(wait=True, timeout=10)
        self.addAsyncCleanup(self.pool.close)
        pool = patch.object(run_events, "_pool", None)
        pool.start()
        self.addCleanup(pool.stop)
        await run_events.setup(self.pool)
        self.run_id = f"run_{uuid.uuid4().hex}"
        self.addAsyncCleanup(run_events.delete_run, self.run_id)

    async def test_events_get_the_next_numbers_in_their_order_and_only_the_last_ends_the_run(self):
        self.assertEqual(await run_events.publish(self.run_id, {"run_began": True}), 1)
        events = [{"content": f"{n} \u00e9 \"'%s"} for n in range(600)]
        self.assertEqual(await run_events.append(self.run_id, [json.dumps(e) for e in events], terminal=True), 601)

        rows, last = [], 1
        while page := await run_events.read_since(self.run_id, last):
            rows += page
            last = page[-1]["seq"]
        self.assertEqual([row["seq"] for row in rows], list(range(2, 602)))
        self.assertEqual([row["event"] for row in rows], events)
        self.assertEqual([row["seq"] for row in rows if row["terminal"]], [601])
        self.assertEqual(await run_events.latest_seq(self.run_id), 601)

    async def test_two_writers_each_keep_their_order_and_no_number_is_left_out(self):
        async def write(name, times):
            async with event_writer.events_of(self.run_id) as events:
                for n in range(times):
                    await events.publish({"activity": {"type": "step.coding", "by": name, "n": n}})
                    await asyncio.sleep(0.002)

        await asyncio.gather(write("workflow", 100), write("runner", 100))

        rows = await run_events.read_since(self.run_id)
        self.assertEqual([row["seq"] for row in rows], list(range(1, 201)))
        for name in ("workflow", "runner"):
            self.assertEqual([r["event"]["activity"]["n"] for r in rows if r["event"]["activity"]["by"] == name], list(range(100)))

    async def test_a_text_with_characters_that_postgres_refuses_is_stored_without_them(self):
        texts = ["a\x00b", "half \ud83d", "\ude00 half", "whole \U0001f600", "a \\u0000 in words", {"k\x00": ["\x00", 1]}]
        async with event_writer.events_of(self.run_id) as events:
            for text in texts:
                await events.publish({"content": text, "n": 1})
            for piece in ("one \x00", "two \ud83d", "\ude00"):
                await events.publish({"content": piece})
        rows = [row["event"]["content"] for row in await run_events.read_since(self.run_id)]
        self.assertEqual(rows[:6], ["a\ufffdb", "half \ufffd", "\ufffd half", "whole \U0001f600", "a \\u0000 in words", {"k\ufffd": ["\ufffd", 1]}])
        self.assertIn("".join(rows[6:]), ("one \ufffdtwo \U0001f600", "one \ufffdtwo \ufffd\ufffd"))

    async def test_of_a_statement_that_is_refused_everything_before_the_refused_event_is_kept(self):
        events = [json.dumps({"n": n}) for n in range(20)]
        events[13] = '{"private words": NaN}'
        with self.assertRaises(EventsNotStored) as raised:
            await run_events.append(self.run_id, events, terminal=True)
        rows = await run_events.read_since(self.run_id)
        self.assertEqual([(row["seq"], row["event"]["n"], row["terminal"]) for row in rows], [(n + 1, n, False) for n in range(13)])

        error = raised.exception
        self.assertEqual((error.kind, error.sqlstate), ("InvalidTextRepresentation", "22P02"))
        told = "".join(traceback.format_exception(error)) + repr(error.__dict__) + repr(pickle.loads(pickle.dumps(error)))
        self.assertNotIn("private words", told)
        self.assertEqual((error.__cause__, error.__context__), (None, None))

    async def test_readers_that_went_wait_for_no_connection(self):
        busy = [await self.pool.getconn() for _ in range(4)]
        before = asyncio.all_tasks()
        readers = [asyncio.create_task(run_events.read_since(self.run_id)) for _ in range(50)]
        await asyncio.sleep(0.05)
        self.assertEqual(self.pool.get_stats()["requests_waiting"], 50)
        for reader in readers:
            reader.cancel()
        await asyncio.gather(*readers, return_exceptions=True)
        left = asyncio.all_tasks() - before
        for conn in busy:
            await self.pool.putconn(conn)
        self.assertEqual(await run_events.latest_seq(self.run_id), 0)
        self.assertEqual((left, self.pool.get_stats().get("requests_waiting", 0)), (set(), 0))

    async def test_the_reply_of_a_stopped_run_has_all_that_was_written_before_its_events_go(self):
        from dbos import DBOS

        from routes import runs as route
        from tests.service_auth_support import signed_request
        from turn_semantics import turn as turns

        status = SimpleNamespace(status="PENDING", completed_at=None)

        async def cancelled(_run_id, **_kwargs):
            status.status = "CANCELLED"

        async def body():
            async with event_writer.events_of(self.run_id) as events:
                await events.publish({"content": "Hello"})
                await events.written()
                while turns._ended[self.run_id] is not None and not quiet.is_set():
                    await asyncio.sleep(0.01)
                await events.publish({"content": " Ada"})
                await events.written()
                await asyncio.sleep(0.05)
                await events.publish({"content": " and"})
                await events.publish({"content": " others"})
                await asyncio.sleep(3600)

        quiet = asyncio.Event()

        async def found(run_id):
            quiet.set()
            await asyncio.sleep(0)
            return status

        followed = asyncio.Event()

        async def finalizer():
            self.collected = await turns.follow(self.run_id, turns._ended[self.run_id])
            followed.set()

        with patch.object(turns, "POLL_SEC", 3), patch.object(turns, "_status", found), patch.object(route, "_status", found), \
                patch.object(route, "_require_ready"), patch.object(route, "_owner", AsyncMock(return_value="CU1")), \
                patch.object(DBOS, "cancel_workflow_async", cancelled, create=True), \
                patch.object(route.coding_jobs, "stop_run_jobs", AsyncMock(return_value=[])), \
                patch.dict(turns._ended, {self.run_id: asyncio.Event()}), patch.dict(turns._followed_events, {self.run_id: followed}):
            saving, working = asyncio.create_task(finalizer()), asyncio.create_task(body())
            await asyncio.wait_for(quiet.wait(), 5)
            while (seen := _text(row["event"] for row in await run_events.read_since(self.run_id))) == "Hello":
                await asyncio.sleep(0.01)
            await route.cancel_run(self.run_id, signed_request("CU1"))
            await asyncio.wait_for(saving, 5)
            self.assertTrue(self.collected[0].text.startswith(seen), (seen, self.collected[0].text))
            self.assertEqual(self.collected[1], "cancelled")
            await asyncio.sleep(0.1)
            self.assertEqual(await run_events.read_since(self.run_id), [])
            working.cancel()
            await asyncio.gather(working, return_exceptions=True)

    async def test_the_pool_keeps_the_connection_of_a_reader_that_goes(self):
        await run_events.publish(self.run_id, {"content": "a"})
        async with self.pool.connection() as other:
            async with other.transaction():
                await other.execute("LOCK TABLE run_events IN ACCESS EXCLUSIVE MODE")
                scope = anyio.CancelScope()  # what a request's end uses: it cancels again until the reader is gone

                async def read():
                    with scope:
                        await run_events.read_since(self.run_id)

                reader = asyncio.create_task(read())
                async with asyncio.timeout(5):
                    while not (await (await other.execute(
                            "SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND relation = 'run_events'::regclass")).fetchone())["n"]:
                        await asyncio.sleep(0.01)
                scope.cancel()
                await asyncio.wait_for(reader, 5)
        self.assertEqual(len(await run_events.read_since(self.run_id)), 1)
        stats = self.pool.get_stats()
        self.assertEqual((stats.get("connections_lost", 0), stats.get("returns_bad", 0)), (0, 0))


if __name__ == "__main__":
    unittest.main()
