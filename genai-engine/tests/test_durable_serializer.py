"""
Durable runs in the cloud store JSON, never pickle (F-21, UA-700): a row that
asks to be unpickled, written by an earlier release or planted, is refused
unread; Postgres is reached only over verified TLS in production; ended runs'
streamed content goes early; and DBOS's tables get row-level security.

Run with `python -m unittest tests.test_durable_serializer`.
"""
import base64
import datetime
import decimal
import os
import pickle
import unittest
import uuid
from unittest.mock import MagicMock, patch

from dbos import _serialization
from dbos._error import (
    DBOSAwaitedWorkflowCancelledError,
    DBOSMaxStepRetriesExceeded,
    DBOSWorkflowCancelledError,
)
from langchain_core.messages import AIMessage, HumanMessage

import durable_runtime
import run_cleanup
from graph import durable_serializer
from graph.durable_serializer import NAME, StrictJsonSerializer, UnsafeSerializationError
from graph.persisted_errors import PersistedError, ScrubbingSerializer
from graph_tools.base import Artifact, Source, ToolResult
from ports.cloud import postgres_tls
from streaming import user_facing_llm_error

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"

_EXPLOITED: list = []


def _exploit(*args, **kwargs):
    _EXPLOITED.append("ran")


class _Payload:
    def __reduce__(self):
        return (_exploit, ())


def _planted_pickle() -> str:
    return base64.b64encode(pickle.dumps({"output": _Payload()})).decode()


class RoundTripTest(unittest.TestCase):
    def setUp(self):
        self.s = StrictJsonSerializer()

    def back(self, value):
        stored = self.s.serialize(value)
        self.assertIsInstance(stored, str)
        return self.s.deserialize(stored)

    def test_workflow_inputs_keep_their_shape(self):
        inputs = {"args": ("run-1", {"customer_id": "c1", "query": "hi", "tools": [], "n": 3, "on": True,
                                     "missing": None, "ratio": 0.5}), "kwargs": {}}
        self.assertEqual(self.back(inputs), inputs)

    def test_the_other_plain_types(self):
        value = {"t": (1, (2, 3)), "s": {1, 2}, "f": frozenset({"a"}), "b": b"\x00\xff",
                 "dt": datetime.datetime(2026, 12, 25, 9, 30, tzinfo=datetime.timezone.utc),
                 "d": datetime.date(2026, 12, 25), "dec": decimal.Decimal("0.10"), "u": uuid.UUID(int=7),
                 "intkeys": {1: "a", 2: "b"}, "__dbos_t": "a key that looks like the tag"}
        self.assertEqual(self.back(value), value)

    def test_an_llm_steps_response_replays_as_a_message(self):
        message = AIMessage(
            content=[{"type": "text", "text": "Hello"}],
            tool_calls=[{"name": "web_search", "args": {"q": "lisbon"}, "id": "call_1", "type": "tool_call"}],
            usage_metadata={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
            response_metadata={"model_name": "gpt-x", "finish_reason": "tool_calls"},
            id="msg_1",
        )
        out = self.back({"response": message, "parsed": {"a": 1}, "parsing_error": None, "model": "gpt-x"})
        self.assertIsInstance(out["response"], AIMessage)
        self.assertEqual(out["response"].tool_calls[0]["args"], {"q": "lisbon"})
        self.assertEqual(out["response"].usage_metadata["total_tokens"], 15)
        self.assertEqual(out["response"].content, message.content)
        self.assertEqual(out["parsed"], {"a": 1})
        self.assertIsInstance(self.back(HumanMessage("x")), HumanMessage)

    def test_vendor_metadata_on_a_message_never_fails_the_record(self):
        import enum

        class Finish(enum.Enum):
            STOP = 1

        class SdkThing:
            def __str__(self):
                return "sdk-thing"

        message = AIMessage(content="ok", response_metadata={"finish_reason": Finish.STOP, "raw": SdkThing(),
                                                             "ratings": ({"p": 0.1},)})
        out = self.back(message)
        self.assertEqual(out.response_metadata, {"finish_reason": 1, "raw": "sdk-thing", "ratings": [{"p": 0.1}]})

    def test_a_tool_steps_result_replays_as_a_tool_result(self):
        result = ToolResult(content="found", artifacts=[Artifact("a1", "k", "application/pdf", "f.pdf", 3)],
                            sources=[Source(title="t", url="https://example.com", ref={"key": "x"})],
                            state_patch={"todos": [{"text": "a"}]}, usage={"credits": 1})
        out = self.back((result, None, 12))
        self.assertEqual(out, (result, None, 12))
        self.assertIsInstance(out[0].artifacts[0], Artifact)

    def test_errors_keep_what_recovery_and_the_user_message_read(self):
        out = self.back(RuntimeError(f"Incorrect API key provided: {KEY}"))
        self.assertIsInstance(out, PersistedError)
        self.assertNotIn(KEY, str(out))
        retries = self.back(DBOSMaxStepRetriesExceeded("llm_invoke", 3, [PersistedError("RateLimitError", "429")]))
        self.assertIsInstance(retries, DBOSMaxStepRetriesExceeded)
        self.assertEqual((retries.step_name, retries.max_retries), ("llm_invoke", 3))
        self.assertIsInstance(retries.errors[0], PersistedError)
        self.assertEqual(user_facing_llm_error(retries, "openai")[0], "rate_limit")
        self.assertIsInstance(self.back(DBOSWorkflowCancelledError("Workflow r is cancelled.")),
                              DBOSWorkflowCancelledError)

    def test_every_error_reads_back_as_the_pickling_serializer_read_it(self):
        pickling = ScrubbingSerializer()
        for error in (DBOSWorkflowCancelledError("Workflow r is cancelled."), DBOSAwaitedWorkflowCancelledError("r"),
                      DBOSMaxStepRetriesExceeded("s", 2, [ValueError("x")]), PersistedError("T", "m"),
                      KeyError("k"), RuntimeError(f"401 {KEY}")):
            before, after = pickling.deserialize(pickling.serialize(error)), self.back(error)
            self.assertIs(type(after), type(before), error)
            self.assertEqual(str(after), str(before))


class RefusalTest(unittest.TestCase):
    def setUp(self):
        self.s = StrictJsonSerializer()

    def test_anything_else_is_refused_when_written(self):
        import enum
        from dataclasses import dataclass

        class Plain(enum.Enum):
            A = object()

        @dataclass
        class Unlisted:
            x: int = 1

        for value in (object(), lambda: 1, Unlisted(), Plain.A, {"nested": [object()]}):
            with self.assertRaises(TypeError):
                self.s.serialize(value)

    def test_a_row_cannot_name_a_class_to_build(self):
        for row in ('{"__dbos_t":"dataclass","cls":"os.system","v":{}}',
                    '{"__dbos_t":"dbos_error","cls":"OSError","args":[]}',
                    '{"__dbos_t":"dbos_error","cls":"_Payload","args":[]}',
                    '{"__dbos_t":"pickle","v":"gASV"}'):
            with self.assertRaises(TypeError):
                self.s.deserialize(row)


class PickleRowsAreNeverReadTest(unittest.TestCase):
    def setUp(self):
        _EXPLOITED.clear()
        self.previous = _serialization.DBOSDefaultSerializer
        self.s = durable_serializer.install()
        self.addCleanup(setattr, _serialization, "DBOSDefaultSerializer", self.previous)

    def test_a_planted_py_pickle_row_is_refused_unread(self):
        for read in (lambda: _serialization.deserialize_value(_planted_pickle(), "py_pickle", self.s),
                     lambda: _serialization.deserialize_args(_planted_pickle(), "py_pickle", self.s),
                     lambda: _serialization.deserialize_exception(_planted_pickle(), "py_pickle", self.s)):
            with self.assertRaises(UnsafeSerializationError):
                read()
        self.assertEqual(_EXPLOITED, [])

    def test_a_row_the_previous_release_wrote_is_refused_unread(self):
        stored = ScrubbingSerializer().serialize({"output": _Payload()})
        with self.assertRaises(TypeError):
            _serialization.deserialize_value(stored, "py_pickle_scrubbed", self.s)
        with self.assertRaises(ValueError):
            _serialization.deserialize_value(stored, None, self.s)
        self.assertEqual(_EXPLOITED, [])

    def test_nothing_is_written_as_pickle(self):
        with self.assertRaises(UnsafeSerializationError):
            _serialization.serialize_value({"a": 1}, _serialization.WorkflowSerializationFormat.NATIVE, self.s)
        value, name = _serialization.serialize_value({"a": 1}, None, self.s)
        self.assertEqual(name, NAME)

    def test_the_cloud_runtime_hands_dbos_this_serializer(self):
        dbos_cls = MagicMock()
        with patch.object(durable_runtime, "_dbos_constructed", False), \
             patch.object(durable_runtime, "DATABASE_URL", "postgresql://user:pw@localhost:5432/postgres"), \
             patch("dbos.DBOS", dbos_cls), \
             patch.object(durable_runtime, "_quiet_idle_polling"):
            durable_runtime._construct_dbos()
        serializer = dbos_cls.call_args.kwargs["config"]["serializer"]
        self.assertEqual(serializer.name(), NAME)
        self.assertIsInstance(_serialization.DBOSDefaultSerializer, durable_serializer._RefusedPickle)


class DatabaseTlsTest(unittest.TestCase):
    URL = "postgresql://postgres.ref:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres"
    PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"

    def check(self, url, **kwargs):
        written = []

        def write(pem):
            written.append(pem)
            return "/run/ca/root.crt"

        return durable_runtime.tls_checked_url(url, write_cert=write, **kwargs), written

    def test_production_refuses_a_connection_that_does_not_verify_the_server(self):
        for url in (self.URL, self.URL + "?sslmode=require", self.URL + "?sslmode=prefer",
                    self.URL + "?sslmode=disable", self.URL + "?sslmode=verify-ca",
                    "host=db.example.com sslmode=verify-full"):
            with self.assertRaises(durable_runtime.DatabaseTlsError, msg=url) as ctx:
                self.check(url, required=True, root_cert_pem=self.PEM)
            self.assertIn("DATABASE_TLS_UNVERIFIED", str(ctx.exception))

    def test_verify_full_needs_a_ca(self):
        with self.assertRaises(durable_runtime.DatabaseTlsError):
            self.check(self.URL + "?sslmode=verify-full", required=True)

    def test_verify_full_with_the_ca_passes_and_points_libpq_at_it(self):
        url, written = self.check(self.URL + "?sslmode=verify-full", required=True, root_cert_pem=self.PEM)
        self.assertIn("sslmode=verify-full", url)
        self.assertIn("sslrootcert=%2Frun%2Fca%2Froot.crt", url)
        self.assertEqual(written, [self.PEM])
        own, written = self.check(self.URL + "?sslmode=verify-full&sslrootcert=system", required=True)
        self.assertIn("sslrootcert=system", own)
        self.assertEqual(written, [])
        via_env, _ = self.check(self.URL, required=True, root_cert_pem=self.PEM, pgsslmode="verify-full")
        self.assertIn("sslmode=verify-full", via_env)

    def test_a_space_in_a_parameter_stays_one_libpq_reads(self):
        url, _ = self.check(self.URL + "?sslmode=verify-full&options=-c%20search_path%3Dapp",
                            required=True, root_cert_pem=self.PEM)
        self.assertIn("options=-c%20search_path%3Dapp", url)
        self.assertNotIn("+", url)

    def test_unless_required_the_url_is_unchanged(self):
        self.assertEqual(self.check(self.URL, required=False)[0], self.URL)
        self.assertEqual(self.check("sqlite:///tmp/x.db", required=False)[0], "sqlite:///tmp/x.db")
        self.assertIsNone(self.check(None, required=True)[0])

    def test_startup_in_the_cloud_keeps_durable_runs_off_with_a_clear_error(self):
        for cloud in ({"APP_ENV": "production"}, {"APP_ENV": "development", "FLY_APP_NAME": "genai-retrieval-server-development"}):
            with self.subTest(cloud=cloud):
                env = {"FLY_APP_NAME": "", **cloud, "DATABASE_URL": self.URL + "?sslmode=require"}
                with patch.dict(os.environ, env), self.assertLogs(durable_runtime.logger, level="ERROR") as logs:
                    self.assertIsNone(durable_runtime._database_url())
                self.assertIn("DATABASE_TLS_UNVERIFIED", "\n".join(logs.output))
                self.assertNotIn(":pw@", "\n".join(logs.output))

    def test_on_a_laptop_the_url_is_used_as_it_is(self):
        env = {"APP_ENV": "development", "FLY_APP_NAME": "", "DATABASE_URL": self.URL + "?sslmode=require"}
        with patch.dict(os.environ, env):
            self.assertEqual(durable_runtime._database_url(), self.URL + "?sslmode=require")

    def test_the_ca_file_is_private(self):
        path = postgres_tls.write_root_cert(self.PEM)
        self.addCleanup(os.remove, path)
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        with open(path) as f:
            self.assertEqual(f.read(), self.PEM)


class _Cursor:
    def __init__(self, rowcount=0, rows=(), one=None):
        self.rowcount, self.rows, self.one = rowcount, rows, one

    async def fetchall(self):
        return list(self.rows)

    async def fetchone(self):
        return self.one


class _Conn:
    def __init__(self, answers):
        self.answers = list(answers)
        self.sql, self.params = [], []

    async def execute(self, statement, params=None):
        self.sql.append(statement if isinstance(statement, str) else statement.as_string(None))
        self.params.append(params)
        return self.answers.pop(0) if self.answers else _Cursor()


class _Pool:
    def __init__(self, conn):
        self.conn = conn

    def connection(self):
        conn = self.conn

        class _Ctx:
            async def __aenter__(self):
                return conn

            async def __aexit__(self, *exc):
                return False

        return _Ctx()


class StartupHousekeepingTest(unittest.IsolatedAsyncioTestCase):
    async def test_runs_an_earlier_serializer_left_pending_end_unread(self):
        conn = _Conn([_Cursor(one={"t": "dbos.workflow_status"}), _Cursor(rowcount=2)])
        with patch.object(durable_runtime, "_pool", _Pool(conn)):
            await durable_runtime._expire_unreadable_runs()
        update = conn.sql[1]
        self.assertIn("SET status = 'CANCELLED'", update)
        self.assertIn("serialization IS DISTINCT FROM", update)
        self.assertIn("('PENDING', 'ENQUEUED')", update)
        self.assertEqual(conn.params[1][2], NAME)
        self.assertNotIn("inputs", update)

    async def test_a_database_without_dbos_tables_is_left_alone(self):
        conn = _Conn([_Cursor(one={"t": None})])
        with patch.object(durable_runtime, "_pool", _Pool(conn)):
            await durable_runtime._expire_unreadable_runs()
        self.assertEqual(len(conn.sql), 1)

    async def test_dbos_tables_get_row_level_security(self):
        conn = _Conn([_Cursor(rows=[{"relname": "workflow_status"}, {"relname": "operation_outputs"}])])
        with patch.object(durable_runtime, "_pool", _Pool(conn)):
            await durable_runtime._enable_dbos_row_level_security()
        self.assertEqual(conn.params[0], (durable_runtime.DBOS_SYSTEM_SCHEMA,))
        self.assertEqual(conn.sql[1:], [
            f'ALTER TABLE "{durable_runtime.DBOS_SYSTEM_SCHEMA}"."workflow_status" ENABLE ROW LEVEL SECURITY',
            f'ALTER TABLE "{durable_runtime.DBOS_SYSTEM_SCHEMA}"."operation_outputs" ENABLE ROW LEVEL SECURITY',
        ])

    async def test_an_ended_runs_streamed_events_go_once_the_content_window_passes(self):
        from dbos import DBOS
        from unittest.mock import AsyncMock

        conn = _Conn([])
        with patch.object(DBOS, "list_workflows_async", AsyncMock(return_value=[])), \
             patch.object(durable_runtime, "get_pool", return_value=_Pool(conn)):
            await run_cleanup.sweep(3600, 300)
        streamed = conn.sql[-1]
        self.assertIn("DELETE FROM run_events e WHERE NOT e.terminal", streamed)
        self.assertIn("w.completed_at <= %s AND w.attributes->>'reply' IS DISTINCT FROM %s", streamed)
        statuses, cutoff_ms, kept = conn.params[-1]
        self.assertEqual(kept, "due", "the reply is still made of them: test_run_cleanup.StreamedEventsTest")
        self.assertIn("SUCCESS", statuses)
        self.assertAlmostEqual(cutoff_ms / 1000, datetime.datetime.now().timestamp() - 300, delta=5)


def _ext(code: int, payload) -> bytes:
    import ormsgpack

    return ormsgpack.packb(ormsgpack.Ext(code, ormsgpack.packb(payload)))


_PLANTED = [
    (0, (__name__, "_exploit", "x")),                 # EXT_CONSTRUCTOR_SINGLE_ARG
    (1, (__name__, "_exploit", [])),                  # EXT_CONSTRUCTOR_POS_ARGS
    (2, (__name__, "_exploit", {})),                  # EXT_CONSTRUCTOR_KW_ARGS
    (3, (__name__, "_Payload", "x", "__reduce__")),   # EXT_METHOD_SINGLE_ARG
    (5, (__name__, "_PlantedModel", {"x": 1}, None)),  # EXT_PYDANTIC_V2
]


class _PlantedModel:
    def __init__(self, **kwargs):
        _exploit()


class CheckpointSerdeTest(unittest.TestCase):
    """LangGraph's checkpoint blobs (public.checkpoint_blobs / checkpoint_writes)
    are read back when a run resumes: a row must not be able to name code."""

    def setUp(self):
        _EXPLOITED.clear()

    def test_a_planted_checkpoint_blob_runs_nothing(self):
        serde = durable_serializer.checkpoint_serde()
        for code, payload in _PLANTED:
            serde.loads_typed(("msgpack", _ext(code, payload)))
        self.assertEqual(_EXPLOITED, [])
        for kind in ("pickle", "json"):
            try:
                serde.loads_typed((kind, b'{"lc": 2, "type": "constructor", "id": ["os", "system"], "args": ["true"]}'))
            except Exception:
                pass
        self.assertEqual(_EXPLOITED, [])

    def test_the_default_serializer_would_have_run_it(self):
        from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer

        with patch("langgraph.checkpoint.serde._msgpack.STRICT_MSGPACK_ENABLED", False):
            JsonPlusSerializer().loads_typed(("msgpack", _ext(*_PLANTED[0])))
        self.assertEqual(_EXPLOITED, ["ran"])

    def test_a_runs_state_still_round_trips(self):
        import uuid as uuid_module

        from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
        from langgraph.types import Command, Interrupt, Send

        serde = durable_serializer.checkpoint_serde()
        state = {
            "conversation_history": [{"role": "user", "content": "hi"}],
            "loop_messages": [HumanMessage("q"), AIMessage("a", tool_calls=[
                {"name": "web_search", "args": {"q": "x"}, "id": "c1", "type": "tool_call"}]),
                ToolMessage("r", tool_call_id="c1")],
            "usage": {"total_tokens": 3, "by_model": {"m": {"input_tokens": 1}}},
            "when": datetime.datetime(2026, 12, 25, tzinfo=datetime.timezone.utc),
            "id": uuid_module.UUID(int=5), "tags": {"a", "b"},
            "resume": Command(resume={"answer": "yes"}), "send": Send("node", {"x": 1}),
            "interrupt": Interrupt(value={"type": "human_input"}, id="i1"),
        }
        back = serde.loads_typed(serde.dumps_typed(state))
        resume = back.pop("resume")
        self.assertIsInstance(resume, Command)
        self.assertEqual(resume.resume, {"answer": "yes"})
        self.assertEqual(back, {k: v for k, v in state.items() if k != "resume"})
        self.assertIsInstance(back["loop_messages"][1], AIMessage)

    def test_the_cloud_checkpointer_is_built_with_it(self):
        import asyncio

        import langgraph.checkpoint.postgres.aio  # noqa: F401  imported before the pool class is patched

        built = {}

        class _Pool:
            def __init__(self, *args, **kwargs):
                pass

            async def open(self, *args, **kwargs):
                return None

            async def close(self):
                return None

        class _Saver:
            def __init__(self, conn, serde=None):
                built["serde"] = serde

            async def setup(self):
                raise RuntimeError("stop here")

        with patch.object(durable_runtime, "_dbos_constructed", True), \
             patch.object(durable_runtime, "DATABASE_URL", "postgresql://u:p@127.0.0.1:1/postgres"), \
             patch("psycopg_pool.AsyncConnectionPool", _Pool), \
             patch("langgraph.checkpoint.postgres.aio.AsyncPostgresSaver", _Saver), \
             self.assertLogs(durable_runtime.logger, level="ERROR"):
            asyncio.run(durable_runtime.startup())
        serde = built["serde"]
        serde.loads_typed(("msgpack", _ext(*_PLANTED[0])))
        self.assertEqual(_EXPLOITED, [])


if __name__ == "__main__":
    unittest.main()
