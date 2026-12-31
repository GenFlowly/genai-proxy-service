"""The connections PostgresText keeps: used by one call at a time, replaced
when they die, never handed on in a state a call left behind."""
import os
import socket
import subprocess
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

import text_fixtures as fx
from encoding_library.adapters import _postgres_connections as connections
from encoding_library.adapters import postgres_text
from encoding_library.adapters._postgres_connections import Connections
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core import metrics
from encoding_library.core.types import Chunk, Doc

LOST = {"adapter": "postgres_text", "code": postgres_text.CONNECTION_LOST}


def until(condition, seconds=10.0):
    """What condition() returns once it is true."""
    deadline = time.monotonic() + seconds
    while True:
        value = condition()
        if value:
            return value
        if time.monotonic() > deadline:
            raise AssertionError("it did not happen in time")
        time.sleep(0.01)


def in_threads(*calls):
    """Runs them at once; what each returned or raised."""
    out = [None] * len(calls)

    def run(index, call):
        try:
            out[index] = call()
        except Exception as e:
            out[index] = e

    threads = [threading.Thread(target=run, args=pair) for pair in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    return out


def put(index, key, *texts, version=1):
    index.put(Doc("p", "memory", key, "", version=version), [Chunk(n, text) for n, text in enumerate(texts)])


class _Connection:
    """As much of a psycopg connection as Connections looks at."""

    def __init__(self):
        from psycopg.pq import TransactionStatus

        self.status = TransactionStatus
        self.mine, self.theirs = socket.socketpair()
        self.info = SimpleNamespace(transaction_status=TransactionStatus.IDLE)
        self.closed = False

    def fileno(self):
        return self.mine.fileno()

    def close(self):
        self.closed = True
        self.mine.close()
        self.theirs.close()


class KeptConnectionsTest(unittest.TestCase):
    def make(self, **options) -> Connections:
        self.opened: list[_Connection] = []

        def connect():
            self.opened.append(_Connection())
            return self.opened[-1]

        kept = Connections(connect, **options)

        def end():
            kept.close()
            for conn in self.opened:
                conn.close()

        self.addCleanup(end)
        return kept

    def test_calls_one_after_the_other_share_a_connection(self):
        kept = self.make()
        for _ in range(5):
            with kept.one() as conn:
                self.assertIsNone(conn.prepare_threshold)
        self.assertEqual((len(self.opened), conn.closed), (1, False))

    def test_calls_at_once_never_share_one_and_never_open_more_than_the_most(self):
        kept = self.make(max_connections=3, wait_seconds=30)
        busy, lock, shared, most = set(), threading.Lock(), [], [0]

        def call():
            for _ in range(20):
                with kept.one() as conn:
                    with lock:
                        shared.append(conn in busy)
                        busy.add(conn)
                        most[0] = max(most[0], len(busy))
                    time.sleep(0.0005)
                    with lock:
                        busy.discard(conn)

        self.assertEqual(in_threads(*[call] * 12), [None] * 12)
        self.assertEqual((len(shared), any(shared)), (240, False))
        self.assertLessEqual(max(most[0], len(self.opened)), 3)

    def test_a_call_waits_for_a_connection_and_not_for_ever(self):
        kept = self.make(max_connections=1, wait_seconds=0.05)
        with kept.one() as first:
            started = time.monotonic()
            with self.assertRaises(TextIndexError) as raised:
                with kept.one():
                    self.fail("two calls on one connection")
            self.assertGreaterEqual(time.monotonic() - started, 0.05)
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_connections_in_use", True))
        with kept.one() as second:
            self.assertIs(first, second)

    def test_a_waiting_call_gets_the_connection_that_is_given_back(self):
        kept = self.make(max_connections=1, wait_seconds=30)
        taken = threading.Event()

        def hold():
            with kept.one() as conn:
                taken.set()
                time.sleep(0.05)
                return conn

        def wait():
            taken.wait(10)
            with kept.one() as conn:
                return conn

        first, second = in_threads(hold, wait)
        self.assertIs(first, second)

    def test_a_connection_left_inside_a_transaction_is_not_used_again(self):
        kept = self.make()
        for status in ("INTRANS", "INERROR", "ACTIVE", "UNKNOWN"):
            with self.subTest(status):
                with kept.one() as conn:
                    conn.info.transaction_status = getattr(conn.status, status)
                self.assertTrue(conn.closed)
                with kept.one() as after:
                    self.assertIsNot(after, conn)

    def test_a_connection_the_other_side_ended_is_not_used_again(self):
        kept = self.make()
        for end in (lambda conn: conn.theirs.close(), lambda conn: conn.theirs.send(b"E57P01"), lambda conn: conn.close()):
            with kept.one() as conn:
                pass
            end(conn)
            with kept.one() as after:
                self.assertIsNot(after, conn)
            self.assertTrue(conn.closed)

    def test_a_new_connection_ends_the_idle_ones(self):
        kept = self.make(max_connections=3)
        with kept.one(), kept.one(), kept.one():
            pass
        with kept.one(fresh=True) as conn:
            self.assertIs(conn, self.opened[-1])
        self.assertEqual([conn.closed for conn in self.opened], [True, True, True, False])

    def test_an_idle_connection_is_closed_without_another_call(self):
        kept = self.make(idle_seconds=0.05)
        with kept.one(), kept.one():
            pass
        until(lambda: all(conn.closed for conn in self.opened))
        with kept.one() as conn:
            self.assertFalse(conn.closed)

    def test_a_connection_is_given_back_when_no_thread_can_be_started(self):
        kept = self.make(idle_seconds=0.05)
        with mock.patch.object(connections.threading.Timer, "start", side_effect=RuntimeError):
            with kept.one() as first:
                pass
        time.sleep(0.1)
        self.assertFalse(first.closed)
        with kept.one():
            self.assertTrue(first.closed)

    def clock(self) -> list[float]:
        """The seconds that have passed, for the test to set."""
        passed = [0.0]
        patched = mock.patch.object(connections, "_now", lambda: (passed[0], passed[0]))
        patched.start()
        self.addCleanup(patched.stop)
        return passed

    def test_a_connection_in_use_is_not_idle(self):
        passed = self.clock()
        kept = self.make(idle_seconds=60)
        with kept.one():
            pass
        passed[0] = 59
        with kept.one() as conn:
            passed[0] = 200
            kept._sweep()
            self.assertFalse(conn.closed)
        with kept.one() as after:
            self.assertIs(after, conn)

    def test_a_connection_is_closed_at_its_greatest_age_however_busy_it_is(self):
        passed = self.clock()
        kept = self.make(max_age_seconds=100, idle_seconds=60)
        for second in range(0, 350, 5):
            passed[0] = second
            with kept.one():
                pass
        self.assertEqual([conn.closed for conn in self.opened], [True, True, True, False])

    def test_a_frozen_process_s_clock_does_not_keep_a_connection(self):
        kept = self.make(idle_seconds=60)
        with kept.one() as conn:
            pass
        later = time.time() + 61
        with mock.patch.object(connections.time, "time", return_value=later):
            with kept.one() as after:
                self.assertIsNot(after, conn)
        self.assertTrue(conn.closed)

    def test_a_server_that_cannot_be_reached_takes_no_place(self):
        kept = Connections(mock.Mock(side_effect=OSError("the address")), max_connections=1, wait_seconds=0.01)
        for _ in range(3):
            with self.assertRaises(TextIndexError) as raised:
                with kept.one():
                    self.fail("there is no connection")
            self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_unavailable", True))
            self.assertTrue(raised.exception.__suppress_context__)

    def test_close_ends_them_all(self):
        kept = self.make(max_connections=2)
        with kept.one():
            with kept.one():
                pass
            kept.close()
            self.assertEqual([conn.closed for conn in self.opened], [False, True])
        self.assertTrue(all(conn.closed for conn in self.opened))
        with self.assertRaises(TextIndexError) as raised:
            with kept.one():
                self.fail("closed")
        self.assertEqual(raised.exception.code, "postgres_connections_closed")
        kept.close()

    def test_close_wakes_a_call_that_waits(self):
        kept = self.make(max_connections=1, wait_seconds=30)

        def wait():
            with kept.one():
                self.fail("closed")

        with kept.one():
            waiting = []
            thread = threading.Thread(target=lambda: waiting.extend(in_threads(wait)))
            thread.start()
            time.sleep(0.05)
            started = time.monotonic()
            kept.close()
            thread.join(10)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(waiting[0].code, "postgres_connections_closed")

    def test_limits_that_make_no_sense_are_refused(self):
        for options in ({"max_connections": 0}, {"wait_seconds": -1}, {"idle_seconds": 0}, {"max_age_seconds": 0}):
            with self.assertRaises(ValueError):
                Connections(_Connection, **options)


class _Cutting:
    """A server between an index and Postgres that cuts the wire at a COMMIT:
    `after` it was done, so that only its answer is lost, or before it arrives."""

    def __init__(self, dsn):
        from psycopg.conninfo import conninfo_to_dict, make_conninfo

        asked = conninfo_to_dict(dsn)
        self._server = (asked["host"], int(asked["port"]))
        self._listener = socket.create_server(("127.0.0.1", 0))
        # In the clear, to see the COMMIT go by.
        self.dsn = make_conninfo(dsn, host="127.0.0.1", port=self._listener.getsockname()[1], sslmode="disable",
                                 gssencmode="disable")
        self.clients = 0
        self._cuts, self._after, self._then = 0, True, None
        threading.Thread(target=self._serve, daemon=True).start()

    def cut(self, times=1, *, after=True, then=None):
        """The next `times` COMMITs; `then` is called before the client can know."""
        self._cuts, self._after, self._then = times, after, then

    def _serve(self):
        while True:
            try:
                client, _ = self._listener.accept()
            except OSError:
                return
            self.clients += 1
            server = socket.create_connection(self._server)
            for source, target, answers in ((client, server, False), (server, client, True)):
                threading.Thread(target=self._pump, args=(source, target, answers), daemon=True).start()

    def _pump(self, source, target, answers):
        # What Postgres answers a COMMIT with, and what it is asked with.
        sign = b"COMMIT\x00"
        try:
            while data := source.recv(65536):
                if self._cuts and answers == self._after and sign in data:
                    self._cuts -= 1
                    if self._then is not None:
                        self._then()
                    break
                target.sendall(data)
        except OSError:
            pass
        for end in (source, target):
            try:
                end.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def close(self):
        self._listener.close()


class _Server(unittest.TestCase):
    def setUp(self):
        self.sandbox = fx.PostgresSandbox(self.dsn())
        self.addCleanup(self.sandbox.close)
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    @staticmethod
    def dsn():
        return fx.postgres_dsn()

    def index(self, **options):
        from psycopg.conninfo import make_conninfo

        options.setdefault("dsn", self.sandbox.dsn)
        options["dsn"] = make_conninfo(options["dsn"], application_name=self.sandbox.table)
        index = self.sandbox.index(**options)
        index.ensure_schema()
        return index

    def texts(self, key="a"):
        return [text for (text,) in self.sandbox.execute(
            f'SELECT text FROM {self.sandbox.table} WHERE "key" = %s ORDER BY n', (key,))]

    def backends(self, condition="true") -> list:
        return [pid for (pid,) in self.sandbox.execute(
            f"SELECT pid FROM pg_stat_activity WHERE application_name = %s AND {condition}", (self.sandbox.table,))]

    def kill(self, pids) -> None:
        self.assertTrue(pids)
        for pid in pids:
            self.assertEqual(self.sandbox.execute("SELECT pg_terminate_backend(%s, 5000)", (pid,)), [(True,)])

    def lost(self) -> float:
        return self.sink.total(metrics.ADAPTER_ERRORS, **LOST)


class _Killed:
    """What a killed connection does to the calls around it."""

    CALLS = (("search", lambda index: [hit.chunk.text for hit in index.search(["p"], ["kettle"])], ["kettle"]),
             ("get", lambda index: [c.text for c in index.get([c.ref for c in index.chunks("p", "memory", "a")])],
              ["kettle", "stove"]),
             ("version", lambda index: index.version("p", "memory", "a"), 1),
             ("count", lambda index: index.count("p"), 2),
             ("items", lambda index: index.items("p", "memory"), [("a", 1)]),
             ("put", lambda index: put(index, "a", "kettle", "stove"), None),
             ("remove", lambda index: index.remove("p", "memory", "nothing"), 0),
             ("remove_partition", lambda index: index.remove_partition("nobody"), 0),
             ("ensure_schema", lambda index: index.ensure_schema(), None))

    def test_between_calls(self):
        index = self.index()
        put(index, "a", "kettle", "stove")
        for name, call, expected in self.CALLS:
            with self.subTest(name):
                self.kill(self.backends())
                self.assertEqual(call(index), expected)
                self.assertEqual(self.texts(), ["kettle", "stove"])

    def test_as_a_call_begins(self):
        """The connection dies after it was looked at."""
        index = self.index()
        put(index, "a", "kettle", "stove")
        for name, call, expected in self.CALLS:
            with self.subTest(name):
                self.kill(self.backends())
                with (mock.patch.object(connections, "_ended_by_the_other_side", return_value=False),
                      self.assertNoLogs("psycopg", "INFO")):
                    self.assertEqual(call(index), expected)
                self.assertEqual(self.texts(), ["kettle", "stove"])

    def _while_it_waits(self, call):
        """What the call returns when its backend is killed in the middle of it."""
        import psycopg

        with psycopg.connect(fx.postgres_dsn()) as holder:
            holder.execute(f"LOCK TABLE {self.sandbox.table} IN ACCESS EXCLUSIVE MODE")
            out = []
            thread = threading.Thread(target=lambda: out.extend(in_threads(call)))
            thread.start()
            self.kill(until(lambda: self.backends("wait_event_type = 'Lock'")))
            until(self.lost)
            holder.rollback()
            thread.join(30)
        return out[0]

    def test_during_a_read(self):
        index = self.index()
        put(index, "a", "kettle", "stove")
        found = self._while_it_waits(lambda: index.search(["p"], ["kettle"]))
        self.assertEqual([hit.chunk.text for hit in found], ["kettle"])
        self.assertEqual(self.lost(), 1)

    def test_during_a_write(self):
        index = self.index()
        put(index, "a", "kettle", "stove")
        self.assertIsNone(self._while_it_waits(lambda: put(index, "a", "garden", version=2)))
        self.assertEqual((self.texts(), index.version("p", "memory", "a")), (["garden"], 2))
        self.assertEqual(self.lost(), 1)

    def test_an_error_in_a_transaction_leaves_the_connection_as_it_was(self):
        index = self.index(max_connections=1)
        put(index, "a", "kettle")
        self.sandbox.execute(f"ALTER TABLE {self.sandbox.table} ADD CHECK (text NOT LIKE '%forbidden%')")
        before = self.backends()
        for _ in range(3):
            with self.assertRaises(TextIndexError) as raised:
                put(index, "a", "forbidden", version=2)
            self.assertEqual(raised.exception.code, "postgres_failed_23514")
            self.assertEqual([hit.chunk.text for hit in index.search(["p"], ["kettle"])], ["kettle"])
        self.assertEqual((self.backends(), self.lost()), (before, 0))

    def test_what_a_call_sets_ends_with_its_transaction(self):
        import psycopg

        index = self.index(max_connections=1, statement_timeout_ms=1234)
        with psycopg.connect(fx.postgres_dsn()) as conn:
            names = ("statement_timeout", "enable_seqscan", "jit")
            expected = [conn.execute(f"SHOW {name}").fetchone() for name in names]
        index.search(["p"], ["kettle"])
        with index._connections.one() as conn:
            self.assertEqual([conn.execute(f"SHOW {name}").fetchone() for name in names], expected)
            self.assertEqual(conn.execute("SELECT count(*) FROM pg_prepared_statements").fetchone(), (0,))

    def test_many_threads(self):
        index = self.index(max_connections=3, wait_seconds=60)

        def work(worker):
            for n in range(8):
                put(index, f"w{worker}", f"kettle {n}", "stove", version=n)
                index.search(["p"], ["kettle"])
                self.assertEqual(index.version("p", "memory", f"w{worker}"), n)
            return worker

        self.assertEqual(in_threads(*[lambda worker=worker: work(worker) for worker in range(10)]), list(range(10)))
        self.assertEqual((index.count("p"), self.lost()), (20, 0))
        self.assertLessEqual(len(self.backends()), 3)


@unittest.skipUnless(fx.postgres_dsn(), fx.SKIP_REASON)
class KilledTest(_Killed, _Server):
    def test_a_kill_between_calls_costs_no_second_try(self):
        index = self.index()
        with index._connections.one() as conn:
            pass
        self.kill(self.backends())
        until(lambda: connections._ended_by_the_other_side(conn))
        index.count("p")
        self.assertEqual(self.lost(), 0)


@unittest.skipUnless(fx.pooler_dsn(), fx.POOLER_SKIP_REASON)
class KilledBehindAPoolerTest(_Killed, _Server):
    @staticmethod
    def dsn():
        return fx.pooler_dsn()


@unittest.skipUnless(fx.postgres_dsn(), fx.SKIP_REASON)
class KeptByTheServerTest(_Server):
    def test_one_connection_serves_every_call(self):
        index = self.index()
        first = self.backends()
        put(index, "a", "kettle parse_config")
        index.search(["p"], ["kettle"], identifier_words=["config"])
        index.chunks("p", "memory", "a")
        index.count("p")
        index.remove("p", "memory", "a")
        index.remove_partition("p")
        self.assertEqual((len(first), self.backends()), (1, first))

    def test_connections_all_in_use(self):
        import psycopg

        index = self.index(max_connections=1, wait_seconds=0.1)
        with psycopg.connect(fx.postgres_dsn()) as holder:
            holder.execute(f"LOCK TABLE {self.sandbox.table} IN ACCESS EXCLUSIVE MODE")
            thread = threading.Thread(target=in_threads, args=(lambda: index.count("p"),))
            thread.start()
            until(lambda: self.backends("wait_event_type = 'Lock'"))
            with self.assertRaises(TextIndexError) as raised:
                index.count("p")
            holder.rollback()
            thread.join(30)
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_connections_in_use", True))
        self.assertEqual(index.count("p"), 0)

    def test_idle_connections_end_and_close_ends_the_rest(self):
        index = self.index(idle_seconds=0.2)
        self.assertEqual(len(self.backends()), 1)
        until(lambda: not self.backends())
        self.assertEqual(index.count("p"), 0)
        index.close()
        until(lambda: not self.backends())
        with self.assertRaises(TextIndexError) as raised:
            index.count("p")
        self.assertEqual(raised.exception.code, "postgres_connections_closed")

    def test_a_server_that_kills_every_connection_is_an_error_that_may_pass(self):
        index = self.index()
        self.sandbox.execute(f"CREATE FUNCTION {self.sandbox.table}_end() RETURNS trigger LANGUAGE plpgsql AS $$"
                             " BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(5); RETURN NEW; END $$")
        self.addCleanup(self.sandbox.execute, f"DROP FUNCTION {self.sandbox.table}_end() CASCADE")
        self.sandbox.execute(f"CREATE TRIGGER ending BEFORE INSERT ON {self.sandbox.table}"
                             f" FOR EACH ROW EXECUTE FUNCTION {self.sandbox.table}_end()")
        with self.assertRaises(TextIndexError) as raised:
            put(index, "a", "kettle")
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_failed_57P01", True))
        self.assertEqual((self.lost(), self.texts(), index.count("p")), (1, [], 0))

    def test_a_connection_that_stops_answering_is_lost_whatever_the_driver_calls_it(self):
        import psycopg

        index = self.index()
        used = []

        def work(conn):
            used.append(conn)
            if len(used) == 1:
                conn.pgconn.send_query(b"SELECT pg_sleep(1)")  # still waited for: a ROLLBACK cannot be sent
                raise psycopg.OperationalError("the socket gave up")
            return "answered"

        with self.assertNoLogs("psycopg", "INFO"):
            self.assertEqual(index._transaction("count", work), "answered")
        self.assertIsNot(used[0], used[1])
        self.assertEqual((used[0].closed, used[1].closed, self.lost()), (True, False, 1))

    def test_a_server_that_became_a_standby_is_left(self):
        index = self.index()
        with index._connections.one() as conn:
            conn.execute("SET default_transaction_read_only = on")
        put(index, "a", "kettle")
        self.assertEqual((self.texts(), self.lost(), conn.closed), (["kettle"], 1, True))

    def test_what_the_driver_refuses_to_send_is_neither_lost_nor_tried_again(self):
        index = self.index()
        with self.assertRaises(TextIndexError) as raised:
            index.count("a\x00b")
        self.assertEqual((raised.exception.code, raised.exception.retriable, self.lost()), ("postgres_failed", False, 0))
        self.assertEqual(len(self.backends()), 1)

    # --- a connection lost at its COMMIT -------------------------------------
    def _cutting(self):
        cutting = _Cutting(fx.postgres_dsn())
        self.addCleanup(cutting.close)
        return cutting, self.index(dsn=cutting.dsn)

    def test_a_put_whose_commit_was_not_answered(self):
        cutting, index = self._cutting()
        for version, after in ((1, True), (2, False)):
            with self.subTest(after=after):
                cutting.cut(after=after)
                put(index, "a", f"kettle {version}", "stove", version=version)
                self.assertEqual((self.texts(), index.version("p", "memory", "a")), ([f"kettle {version}", "stove"], version))
                self.assertEqual((self.lost(), cutting.clients), (version, version + 1))

    def test_a_put_tried_again_does_not_undo_a_newer_one(self):
        cutting, index = self._cutting()
        other = self.sandbox.index(dsn=fx.postgres_dsn())
        cutting.cut(then=lambda: put(other, "a", "newer", version=9))
        put(index, "a", "older", version=1)
        self.assertEqual((self.lost(), self.texts(), index.version("p", "memory", "a")), (1, ["newer"], 9))

    def test_a_remove_whose_commit_was_not_answered_still_says_how_many(self):
        cutting, index = self._cutting()
        for after in (True, False):
            with self.subTest(after=after):
                put(index, "a", "kettle", "stove", "teapot")
                cutting.cut(after=after)
                self.assertEqual((index.remove("p", "memory", "a"), self.texts()), (3, []))

    def test_a_partition_is_removed_whole_whatever_commit_was_not_answered(self):
        cutting = _Cutting(fx.postgres_dsn())
        self.addCleanup(cutting.close)
        index = self.index(dsn=cutting.dsn, delete_batch=4)
        for after, counted in ((True, 6), (False, 10)):
            with self.subTest(after=after):
                for n in range(5):
                    put(index, f"k{n}", "kettle", "stove")
                cutting.cut(after=after)
                self.assertEqual((index.remove_partition("p"), index.count("p")), (counted, 0))

    def test_a_connection_lost_twice_is_an_error_and_the_next_call_is_served(self):
        cutting, index = self._cutting()
        cutting.cut(times=2)
        with self.assertRaises(TextIndexError) as raised:
            index.count("p")
        self.assertTrue(raised.exception.retriable)
        self.assertEqual((index.count("p"), self.lost()), (0, 1))

    # --- fork ----------------------------------------------------------------
    def test_a_forked_child_opens_its_own(self):
        index = self.index()
        mine = self.backends()
        script = os.path.join(os.path.dirname(__file__), "postgres_fork_child.py")
        done = subprocess.run([sys.executable, script, self.sandbox.schema], timeout=60,
                              capture_output=True, text=True, env={**os.environ, "OBJC_DISABLE_INITIALIZE_FORK_SAFETY": "YES"})
        self.assertEqual((done.returncode, done.stdout.split()), (0, ["ok"]), done.stderr[-2000:])
        self.assertEqual(self.backends(), mine)
        index.close()


if __name__ == "__main__":
    unittest.main()
