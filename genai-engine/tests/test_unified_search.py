"""ports/cloud/rag.py: when the unified index answers, what it is built from,
whose key embeds a question, and the comparison beside today's answer. No
vendor, cluster, table or database is reached."""
import logging
import os
import pathlib
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

from encoding_library.adapters.text_common import TextIndexError
from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core import EmbedTarget, RagConfig
from encoding_library.utils.vector_db import VectorDBNotConfigured
from ports.cloud import rag as unified_search
from ports.cloud.rag import COMPARES, FED, RECALL, SEARCH, TOOL, ANSWERS, Before
from tests.unified_index import LARGE, SMALL, FailingText, Index, at

ROOT = pathlib.Path(__file__).resolve().parent.parent
ME, THEM = "CU1", "CU2"
PASSWORD = "not-a-real-password"
READY = {"RAG_TEXT_INDEX": "postgres", "RAG_VECTORS": "zilliz", "RAG_RECORDS": "dynamo",
         "RAG_POSTGRES_DSN": "postgresql://reader@127.0.0.1:1/rag"}
REMOTE = f"postgresql://reader:{PASSWORD}@db.example.com:5432/rag"

SUPABASE = f"postgresql://rag_reader.ref:{PASSWORD}@aws-0-us-east-1.pooler.supabase.com{{}}/postgres?sslmode=verify-full&sslrootcert=/ca"


class _Counts:
    def __init__(self, test):
        self.seen = []
        patched = patch.object(unified_search, "count", lambda name, value=1, **labels: self.seen.append((name, value, labels)))
        patched.start()
        test.addCleanup(patched.stop)

    def of(self, name):
        return [(value, labels) for seen, value, labels in self.seen if seen == name]


class OwnStageTest(unittest.TestCase):
    """The address of another stage's index is refused, whatever else is right about it."""

    def asked(self, dsn=REMOTE, *, row=None, failure=None):
        class Error(Exception):
            sqlstate = "42P01"

        conn = MagicMock()
        conn.__enter__.return_value = conn
        conn.execute.return_value.fetchone.return_value = row
        self.psycopg = MagicMock(Error=Error)
        self.psycopg.connect.return_value = conn
        if failure:
            self.psycopg.connect.side_effect = Error(REMOTE)
        with patch.object(unified_search, "cloud_module", return_value=self.psycopg), patch.dict("os.environ", {"APP_ENV": "production"}):
            unified_search._require_own_stage(dsn)
        return conn.execute.call_args_list[-1].args if self.psycopg.connect.called else None

    def test_only_a_sign_in_of_this_stage_lets_it_answer(self):
        statement, parameters = self.asked(row=(1,))
        self.assertIn("WHERE stage = %s", statement)
        self.assertEqual(parameters, ("production",))
        with self.assertRaises(unified_search.NotOurIndex) as refused:
            self.asked()
        self.assertEqual(unified_search.code_of(refused.exception), "index_of_another_stage")

    def test_a_database_without_the_sign_ins_is_said_by_a_code(self):
        with self.assertRaises(unified_search.NotOurIndex) as failed:
            self.asked(failure=True)
        self.assertEqual((failed.exception.code, failed.exception.__cause__), ("postgres_failed_42P01", None))
        self.assertNotIn(PASSWORD, str(failed.exception))

    def test_an_index_on_this_machine_has_no_stage(self):
        self.assertIsNone(self.asked("postgresql://reader@127.0.0.1:5432/rag"))


class _Environment(unittest.TestCase):
    def setUp(self):
        unified_search.reset()
        self.addCleanup(unified_search.reset)
        self.counts = _Counts(self)
        kept = {name: value for name, value in os.environ.items() if not name.startswith("RAG_")}
        patched = patch.dict("os.environ", {**kept, FED: "on"}, clear=True)
        patched.start()
        self.addCleanup(patched.stop)
        own = patch.object(unified_search, "_require_own_stage")
        self.own_stage = own.start()
        self.addCleanup(own.stop)


class SwitchTest(_Environment):
    def test_an_index_that_this_stages_lambdas_never_signed_in_to_answers_nothing(self):
        os.environ[ANSWERS] = "search"
        self.own_stage.side_effect = unified_search.NotOurIndex("index_of_another_stage")
        with patch.object(unified_search, "_build", return_value=MagicMock()), self.assertLogs(unified_search.logger, logging.ERROR) as logs:
            unified_search.check()
            self.assertFalse(unified_search.answers(SEARCH))
        self.assertIn("code=index_of_another_stage", logs.output[0])

    def test_while_the_proxy_does_not_feed_the_index_every_use_is_answered_as_before(self):
        os.environ[ANSWERS] = "search,tool,recall"
        for fed in ("", "off", "done"):
            with self.subTest(fed), patch.object(unified_search, "_build", return_value=MagicMock()) as build, \
                    self.assertLogs(unified_search.logger, logging.INFO) as logs:
                os.environ[FED] = fed
                unified_search.check()
                self.assertFalse(any(unified_search.answers(use) for use in unified_search.USES))
                build.assert_not_called()
                self.assertIn("rag_not_fed", logs.output[0])
        self.assertEqual(self.counts.seen, [])
        os.environ[FED] = "on"
        with patch.object(unified_search, "_build", return_value=MagicMock()):
            unified_search.check()
        self.assertTrue(all(unified_search.answers(use) for use in unified_search.USES))

    def test_without_the_environment_nothing_of_it_is_built_or_imported(self):
        code = ("import sys; from ports.cloud import rag; rag.check();"
                "assert not any(rag.answers(use) or rag.compares(use) for use in rag.USES);"
                "rag.compare('CU1', 'q', [], use='search', embedded={}, kinds=[], top_n=1);"
                "print([m for m in sys.modules if m.split('.')[0] in ('pymilvus', 'psycopg', 'boto3')"
                " or m.startswith(('encoding_library.core', 'encoding_library.adapters'))])")
        env = {name: value for name, value in os.environ.items() if not name.startswith("RAG_")}
        env["PYTHONPATH"] = os.pathsep.join([str(ROOT), str(ROOT / "engine"), env.get("PYTHONPATH", "")])
        done = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, cwd=ROOT)
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "[]"), done.stderr)

    def test_each_use_is_switched_on_by_itself(self):
        os.environ.update({ANSWERS: "search, Recall", COMPARES: "tool,search"})
        with patch.object(unified_search, "_build", return_value=MagicMock()):
            unified_search.check()
        self.assertEqual([unified_search.answers(use) for use in (SEARCH, TOOL, RECALL)], [True, False, True])
        self.assertEqual([unified_search.compares(use) for use in (SEARCH, TOOL, RECALL)], [False, True, False])

    def test_a_use_named_without_a_usable_environment_is_answered_as_before_and_said_at_the_start(self):
        for environment, code in (
                ({}, "ConfigError"),
                ({**READY, "RAG_VECTORS": "sqlite", "RAG_SQLITE_PATH": "x"}, "ConfigError"),
                ({**READY, "RAG_POSTGRES_DSN": REMOTE}, "DATABASE_TLS_UNVERIFIED"),
                ({**READY, "RAG_POSTGRES_DSN": f"{REMOTE}?sslmode=require"}, "DATABASE_TLS_UNVERIFIED"),
                ({**READY, "RAG_POSTGRES_DSN": f"{REMOTE}?sslmode=verify-full"}, "DATABASE_TLS_UNVERIFIED"),
                ({**READY, "RAG_POSTGRES_DSN": SUPABASE.format(":5432")}, "DATABASE_TRANSACTION_POOLER_REQUIRED")):
            with self.subTest(environment=sorted(environment)):
                unified_search.reset()
                self.counts.seen.clear()
                with patch.dict("os.environ", {**environment, ANSWERS: "search"}), \
                        self.assertLogs(unified_search.logger, logging.ERROR) as logs:
                    unified_search.check()
                    self.assertFalse(unified_search.answers(SEARCH))
                self.assertEqual(self.counts.of("rag_not_ready_total"), [(1, {"source": ANSWERS, "code": code})])
                self.assertNotIn(PASSWORD, "".join(logs.output))

    def test_a_use_nobody_knows_is_said_at_the_start(self):
        os.environ[ANSWERS] = "serach"
        with self.assertLogs(unified_search.logger, logging.ERROR), patch.object(unified_search, "_build", return_value=MagicMock()):
            unified_search.check()
        self.assertEqual(self.counts.of("rag_not_ready_total"), [(1, {"source": ANSWERS, "code": "unknown_use"})])

    def test_a_text_index_that_is_not_there_yet_is_said_once_and_the_answers_stay_as_before_until_it_is(self):
        for failure, code in ((ConnectionError(REMOTE), "ConnectionError"),
                              (TextIndexError("postgres_failed_42P01"), unified_search.TABLE_MISSING),
                              (TextIndexError("postgres_failed_3F000"), unified_search.TABLE_MISSING),
                              (TextIndexError("postgres_failed_42501"), "postgres_failed_42501")):
            with self.subTest(code=code):
                unified_search.reset()
                self.counts.seen.clear()
                rag, os.environ[ANSWERS] = MagicMock(), "search"
                rag.text.version.side_effect = failure
                with patch.object(unified_search, "_build", return_value=rag) as build, \
                        patch.object(unified_search, "CHECK_AGAIN_SECONDS", 0.0), \
                        self.assertLogs(unified_search.logger, logging.INFO) as logs:
                    for _ in range(3):
                        unified_search.check()
                        self.assertFalse(unified_search.answers(SEARCH))
                    rag.text.version.side_effect = None
                    unified_search.check()
                    self.assertTrue(unified_search.answers(SEARCH))
                self.assertEqual(build.call_count, 1)
                self.assertEqual(self.counts.of("rag_not_ready_total"), [(1, {"source": ANSWERS, "code": code})])
                self.assertEqual([line.split()[0].split(":")[-1] for line in logs.output], ["rag_not_ready", "rag_ready"])
                self.assertNotIn(PASSWORD, "".join(logs.output))

    def test_whoever_asks_first_waits_for_nothing(self):
        """answers() is called on the event loop."""
        started, go_on = threading.Event(), threading.Event()
        self.addCleanup(go_on.set)

        def build(compare):
            started.set()
            go_on.wait(10)
            return MagicMock()

        os.environ.update({ANSWERS: "search", COMPARES: "tool"})
        with patch.object(unified_search, "_build", side_effect=build) as built:
            before = time.monotonic()
            self.assertEqual([unified_search.answers(SEARCH) for _ in range(50)], [False] * 50)
            self.assertFalse(unified_search.compares(TOOL))
            self.assertLess(time.monotonic() - before, 1.0)
            self.assertTrue(started.wait(10))
            self.assertFalse(unified_search.answers(SEARCH))
            go_on.set()
            until = time.monotonic() + 10
            while not (unified_search.answers(SEARCH) and unified_search.compares(TOOL)) and time.monotonic() < until:
                time.sleep(0.01)
            self.assertEqual((unified_search.answers(SEARCH), unified_search.compares(TOOL), built.call_count), (True, True, 2))

    def test_a_database_that_is_away_is_asked_again_only_after_a_while(self):
        rag, os.environ[ANSWERS] = MagicMock(), "search"
        rag.text.version.side_effect = ConnectionError()
        with patch.object(unified_search, "_build", return_value=rag), self.assertLogs(unified_search.logger, logging.ERROR):
            unified_search.check()
            for _ in range(20):
                self.assertFalse(unified_search.answers(SEARCH))
        self.assertEqual(rag.text.version.call_count, 1)

    def test_a_database_that_goes_away_later_is_a_failure_of_the_search(self):
        rag, os.environ[ANSWERS] = MagicMock(), "search"
        with patch.object(unified_search, "_build", return_value=rag), patch.object(unified_search, "_target", return_value=None):
            unified_search.check()
            rag.search.side_effect = ConnectionError()
            self.assertTrue(unified_search.answers(SEARCH))
            with self.assertRaises(unified_search.SearchFailed):
                unified_search.search(ME, "plan", use=SEARCH, kinds=["memory"], top_n=5)

    def test_on_supabase_only_the_transaction_pooler_is_taken(self):
        """The session pooler's few connections are the durable runs' (development.md)."""
        direct = f"postgresql://reader:{PASSWORD}@db.ref.supabase.co:{{}}/postgres?sslmode=verify-full&sslrootcert=/ca"
        for refused in (SUPABASE.format(":5432"), SUPABASE.format(""), direct.format(5432), direct.format(5432).upper().replace(
                "POSTGRESQL:", "postgresql:").replace("SSLMODE", "sslmode").replace("SSLROOTCERT", "sslrootcert")):
            os.environ["RAG_POSTGRES_DSN"] = refused
            with self.subTest(refused.partition("@")[2]), self.assertRaises(unified_search.PoolerRequired) as raised:
                unified_search._dsn()
            self.assertNotIn(PASSWORD, str(raised.exception))
        elsewhere = f"{REMOTE}?sslmode=verify-full&sslrootcert=/ca"
        for taken in (SUPABASE.format(":6543"), direct.format(6543), elsewhere, READY["RAG_POSTGRES_DSN"]):
            os.environ["RAG_POSTGRES_DSN"] = taken
            with self.subTest(taken.partition("@")[2]):
                self.assertIn(taken.partition("@")[2].partition("?")[0], unified_search._dsn())

    def test_the_certificate_of_the_database_is_checked_against_the_ca_that_is_given(self):
        os.environ.update({"RAG_POSTGRES_DSN": f"{REMOTE}?sslmode=verify-full", "RAG_POSTGRES_SSL_ROOT_CERT": "a CA's PEM"})
        path = unified_search._dsn().partition("sslrootcert=")[2].partition("&")[0].replace("%2F", "/")
        with open(path) as written:
            self.assertEqual(written.read(), "a CA's PEM")
        self.assertEqual(os.stat(path).st_mode & 0o077, 0)

    def test_the_index_that_compares_has_its_own_connections_and_no_vendor(self):
        os.environ.update({**READY, "RAG_COMPARE_PARALLEL": "3", "RAG_COMPARE_SECONDS": "2"})
        with patch.object(unified_search, "_open_text") as opened:
            answers, compares = unified_search._build(compare=False), unified_search._build(compare=True)
        self.assertEqual(opened.call_count, 2)
        self.assertEqual((sorted(answers.vendors), compares.vendors), (["openai", "voyage"], {}))
        self.assertEqual((compares.config.postgres_max_connections, compares.config.postgres_wait_seconds,
                          compares.config.vector_timeout_seconds), (3, 2.0, 2.0))

    def test_the_cluster_s_driver_logs_nothing_once_the_index_is_built(self):
        """Its log lines quote the filter of a refused call: whose items, and their keys. In a process of its own, since
        the driver sets its log levels when it is imported."""
        code = ("import logging, sys; from unittest.mock import patch; from ports.cloud import rag;"
                "assert 'pymilvus' not in sys.modules;"
                "patch.object(rag, '_open_text').start(); rag._build(compare=False);"
                "from pymilvus.exceptions import MilvusException; from pymilvus.decorators import error_handler;"
                "refused = lambda **kw: (_ for _ in ()).throw(MilvusException(message='customer_id == \"CU1\"'));"
                "names = [n for n in logging.root.manager.loggerDict if n.startswith('pymilvus.') and 'bulk_writer' not in n];"
                "assert 'pymilvus.decorators' in names and 'pymilvus.milvus_client.milvus_client' in names, names;"
                "print([n for n in names if logging.getLogger(n).isEnabledFor(logging.ERROR)])\n"
                "try: error_handler(func_name='search')(refused)()\n"
                "except MilvusException: pass")
        env = {**{name: value for name, value in os.environ.items() if not name.startswith("RAG_")}, **READY}
        env["PYTHONPATH"] = os.pathsep.join([str(ROOT), str(ROOT / "engine"), env.get("PYTHONPATH", "")])
        done = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, cwd=ROOT)
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "[]"), done.stderr)
        self.assertNotIn(ME, done.stderr)

    def test_nothing_is_ever_embedded_for_storing(self):
        os.environ.update(READY)
        with patch.object(unified_search, "_open_text"):
            rag = unified_search._build(compare=False)
        self.assertEqual(rag.kinds(), ["conversation", "memory", "instruction", "part"])
        self.assertEqual({rag.may_embed(ME, kind) for kind in rag.kinds()}, {False})


class TargetTest(_Environment):
    """What a question is embedded with."""

    def target(self, keys, stored=None, cluster=True):
        def own(customer_id, vendor):
            self.assertEqual(customer_id, ME)
            return keys.get(vendor)

        with patch.object(unified_search, "_has_cluster", return_value=cluster), \
                patch.object(unified_search, "_preferences", return_value=stored or {}), \
                patch("encoding_library.utils.vendor_keys.get_customer_embedding_key", own):
            return unified_search._target(ME)

    def test_the_chosen_model_when_there_is_a_key_for_it_else_the_default_of_a_vendor_with_one(self):
        chosen = {"embeddingModel": "voyage-4"}
        self.assertEqual(self.target({"voyage": "v", "openai": "o"}, chosen), EmbedTarget("voyage/voyage-4", "v"))
        self.assertEqual(self.target({"openai": "o"}, chosen), EmbedTarget("openai/text-embedding-3-small", "o"))
        self.assertEqual(self.target({"voyage": "v", "openai": "o"}), EmbedTarget("voyage/voyage-4-large", "v"))
        os.environ["EMBEDDING_DEFAULT_MODELS"] = "voyage=voyage-4-lite"
        self.assertEqual(self.target({"voyage": "v"}), EmbedTarget("voyage/voyage-4-lite", "v"))

    def test_none_without_a_key_or_without_a_cluster(self):
        self.assertIsNone(self.target({}))
        self.assertIsNone(self.target({"voyage": "v"}, cluster=False))

    def test_an_earlier_model_is_asked_with_their_own_key_for_its_vendor_or_not_at_all(self):
        for key, target in (("o", EmbedTarget(SMALL.id, "o")), (None, None)):
            with patch("encoding_library.utils.vendor_keys.get_customer_embedding_key", return_value=key) as own:
                self.assertEqual(unified_search._earlier(ME, SMALL), target)
            own.assert_called_once_with(ME, "openai")

    def test_only_a_cluster_of_their_own_counts_and_is_opened(self):
        platforms = patch.multiple("encoding_library.utils.platform_vector_db", cached_cluster=self.never, assigned_cluster=self.never)
        with platforms, patch("graph.vector_db_endpoints.install") as checks, \
                patch("encoding_library.utils.vector_db._own_client") as opened:
            for missing in (VectorDBNotConfigured(ME), VectorDBNotConfigured(ME, "cluster-1")):
                with patch("encoding_library.utils.vector_db.get_zilliz_credentials", side_effect=missing):
                    self.assertIs(unified_search._has_cluster(ME), False)
                    with self.assertRaises(VectorDBNotConfigured):
                        unified_search._client_for(ME)
            opened.assert_not_called()
            with patch("encoding_library.utils.vector_db.get_zilliz_credentials", return_value=("https://x", "t")) as read:
                self.assertIs(unified_search._has_cluster(ME), True)
                self.assertIs(unified_search._client_for(ME), opened.return_value)
        self.assertEqual({call.args for call in read.call_args_list}, {(ME,)})
        opened.assert_called_once_with(ME, "https://x", "t", record_usage=True)
        checks.assert_called()

    def never(self, *args, **kwargs):
        raise AssertionError("a platform cluster was asked for")


class VendorsTimeTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_vendor_gets_no_more_than_the_searchs_time(self):
        from encoding_library.adapters.voyage import VoyageVendor
        from encoding_library.core.embed.protocol import EmbeddingError
        from graph import off_loop

        given = []

        class Transport:
            def request(self, *args, timeout, **kwargs):
                given.append(timeout)
                raise EmbeddingError("bad_response", "voyage: no answer")

        def embed():
            return VoyageVendor(Transport()).embed(["a question"], spec=LARGE, key="k", input_type="query")

        with self.assertRaises(EmbeddingError):
            await off_loop.search(ME, 20, embed)
        self.assertEqual(len(given), 1)
        self.assertTrue(0 < given[0] <= 20, given)


class UsageTest(unittest.TestCase):
    def test_a_question_is_on_the_customers_usage_at_the_list_price(self):
        with patch("encoding_library.utils.usage_tracking.submit_usage_write", lambda write: write()), \
                patch("encoding_library.utils.usage_tracking.record_embedding_usage") as recorded, \
                patch("encoding_library.utils.embedding_pricing.get_embedding_cost_per_mtok", return_value=2.0):
            unified_search._record_usage(ME, LARGE, 500_000, 1, "query")
        recorded.assert_called_once_with(ME, "VOYAGE", "voyage-4-large", 500_000, 1.0, request_count=1)


class SearchTest(unittest.TestCase):
    def setUp(self):
        self.index = Index().installed(self, answers="search,tool,recall")
        self.index.key_for(ME)

    def find(self, query="blood pressure plan", kinds=unified_search.KINDS, **asked):
        asked = {"use": SEARCH, "top_n": 10, **asked}
        return unified_search.search(ME, query, kinds=kinds, **asked)

    def keys(self, **asked):
        return [found.key for found in self.find(**asked).found]

    def test_another_customers_items_are_never_found_unless_they_are_shared(self):
        for customer in (ME, THEM):
            self.index.add(customer, "instruction", f"INS-{customer}", "blood pressure plan", cosine=0.9)
        self.index.add(THEM, "instruction", "INS-other", "blood pressure plan", cosine=0.9)
        self.assertEqual(self.keys(), ["INS-CU1"])
        shared = {THEM: [("instruction", "INS-CU2")]}
        self.assertEqual({(f.owner, f.key) for f in self.find(shared=shared).found}, {(ME, "INS-CU1"), (THEM, "INS-CU2")})
        self.assertEqual(self.keys(shared={THEM: [("part", "INS-CU2"), ("instruction", "")]}), ["INS-CU1"])
        self.assertEqual([key for _, key in self.index.vendor.asked], ["CU1-key"] * 3)

    def test_an_account_without_a_key_is_answered_by_words(self):
        self.index.targets.clear()
        self.index.add(ME, "memory", "MEM#1", "the Blood Pressure plan")
        answer = self.find(query="PRESSURE")
        self.assertEqual(([(f.key, f.cosine, f.match) for f in answer.found], answer.mode),
                         ([("MEM#1", None, "keyword")], "keyword_only"))

    def test_the_floor_is_the_calls_then_the_environments_then_the_uses(self):
        self.index.add(ME, "memory", "MEM#1", "marble lantern", cosine=0.55)
        self.assertEqual(self.keys(), [])
        self.assertEqual(self.keys(default_floor=0.5), ["MEM#1"])
        self.index.rag.config = RagConfig(floors={"search": 0.6})
        self.assertEqual(self.keys(default_floor=0.5), [])
        self.assertEqual(self.keys(default_floor=0.5, floor=0.4), ["MEM#1"])

    def test_a_conversation_is_one_result_where_it_is_asked_so(self):
        for n in (1, 2):
            self.index.add(ME, "conversation", f"MSG-{n}", "blood pressure plan", cosine=0.9 - n / 10, parent="CON-1")
        self.assertEqual(self.keys(), ["MSG-1", "MSG-2"])
        self.assertEqual([(f.key, f.parent) for f in self.find(per_conversation=True).found], [("MSG-1", "CON-1")])

    def test_a_search_by_meaning_that_fails_leaves_what_the_words_found_and_is_an_error_without_any(self):
        self.index.add(ME, "memory", "MEM#1", "blood pressure plan")
        away = MagicMock(side_effect=ConnectionError("CU1's cluster is away"))
        for part, call in ((self.index.vendor, "embed"), (self.index.vectors, "search")):
            with self.subTest(call), patch.object(part, call, away), self.assertLogs("encoding_library", "WARNING"):
                self.assertEqual(self.keys(), ["MEM#1"])
                with self.assertRaises(unified_search.SearchFailed) as failed:
                    self.find(query="marble")
                self.assertEqual(str(failed.exception), unified_search.BY_MEANING_FAILED)
        self.assertEqual(self.keys(query="marble"), [])
        self.assertEqual(self.keys(query=" "), [])

    def test_an_earlier_model_that_fails_is_an_error_when_nothing_is_found(self):
        self.index.add(ME, "memory", "MEM#old", "marble lantern", cosine=0.8, spec=SMALL)
        ask = self.index.vectors.search

        def search(partition, spec, vector, **kw):
            if spec.id == SMALL.id:
                raise ConnectionError("a cluster is away")
            return ask(partition, spec, vector, **kw)

        with patch.object(self.index.vectors, "search", search), self.assertLogs("encoding_library", "WARNING"), \
                self.assertRaises(unified_search.SearchFailed):
            self.find()

    def test_a_blank_question_reads_nothing_and_finds_nothing(self):
        with patch.object(unified_search, "_target", side_effect=AssertionError("read")):
            for query in ("", "  \n", None):
                self.assertEqual(self.find(query=query), unified_search.Answer([]))

    def test_a_text_index_that_fails_is_an_error(self):
        Index(text=FailingText()).installed(self, answers="search")
        with self.assertRaises(unified_search.SearchFailed) as failed:
            self.find()
        self.assertEqual(str(failed.exception), "ConnectionError")


class UnreadableTargetTest(unittest.TestCase):
    """The real _target(), with one of the things it reads away: the words answer, and nothing found is an error."""

    def setUp(self):
        target = unified_search._target
        self.index = Index().installed(self, answers="search,tool,recall")
        self.index.add(ME, "memory", "MEM#1", "blood pressure plan", cosine=0.9)
        self.counts = _Counts(self)
        for patched in (patch.object(unified_search, "_target", target), self.reading("_has_cluster", return_value=True),
                        self.reading("_preferences", return_value={}),
                        self.reading("get_customer_embedding_key", return_value="k")):
            patched.start()
            self.addCleanup(patched.stop)

    READS = {"_has_cluster": "ports.cloud.rag", "_preferences": "ports.cloud.rag",
             "get_customer_embedding_key": "encoding_library.utils.vendor_keys"}

    def reading(self, name, **answer):
        return patch(f"{self.READS[name]}.{name}", **answer)

    def find(self, query):
        return unified_search.search(ME, query, use=SEARCH, kinds=["memory"], top_n=5)

    def test_with_everything_readable_the_meaning_is_searched(self):
        answer = self.find("marble")
        self.assertEqual(([f.key for f in answer.found], answer.mode, answer.part_failed), (["MEM#1"], "hybrid", False))

    def test_the_cluster_the_choice_or_the_key_cannot_be_read(self):
        for name in self.READS:
            with self.subTest(name), self.reading(name, side_effect=RuntimeError(f"AccessDenied for {ME}")), \
                    self.assertLogs(unified_search.logger, logging.WARNING) as logs:
                self.counts.seen.clear()
                answer = self.find("blood pressure plan")
                self.assertEqual(([(f.key, f.match) for f in answer.found], answer.mode, answer.part_failed),
                                 ([("MEM#1", "keyword")], "keyword_only", True))
                with self.assertRaises(unified_search.SearchFailed) as failed:
                    self.find("marble")
                self.assertEqual(failed.exception.code, unified_search.BY_MEANING_FAILED)
                self.assertEqual(self.counts.of("rag_target_unreadable_total"), [(1, {"policy": SEARCH, "code": "RuntimeError"})] * 2)
                self.assertNotIn(ME, "".join(logs.output))

    def test_no_cluster_or_no_key_is_no_failure(self):
        for name, answer in (("_has_cluster", False), ("get_customer_embedding_key", None)):
            with self.subTest(name), self.reading(name, return_value=answer):
                self.assertEqual(self.find("marble").found, [])
                self.assertEqual([f.key for f in self.find("pressure").found], ["MEM#1"])
        self.assertEqual(self.counts.of("rag_target_unreadable_total"), [])


class OwnKeysOnlyTest(unittest.TestCase):
    """An account that platform keys would serve, with the real choice of the key: only what is stored as the
    customer's own is used, as the index does."""

    def setUp(self):
        real = {name: getattr(unified_search, name) for name in ("_target", "_earlier")}
        self.has_cluster = unified_search._has_cluster
        self.index = Index().installed(self, answers="search,tool,recall")
        self.index.add(ME, "memory", "MEM#1", "blood pressure plan", cosine=0.9)
        self.index.add(ME, "memory", "MEM#2", "marble lantern", cosine=0.9, spec=SMALL)
        self.counts, self.stored, self.pool = _Counts(self), {}, MagicMock()
        self.pool.select.return_value = MagicMock(api_key="platform", key_id="PK-1", model=LARGE.name)
        keys = "encoding_library.utils.vendor_keys."
        for patched in (*(patch.object(unified_search, name, function) for name, function in real.items()),
                        patch.object(unified_search, "_has_cluster", return_value=True),
                        patch.object(unified_search, "_preferences", return_value={}),
                        patch(keys + "_get_decrypted_key", lambda customer, vendor, *_: self.stored.get((customer, vendor))),
                        patch(keys + "_has_own_key", lambda customer, vendor: (customer, vendor) in self.stored),
                        patch(keys + "paygo.account_of", return_value=MagicMock(platform_tier="PAID")),
                        patch(keys + "paygo.check_caps", return_value=None),
                        patch(keys + "_pool", return_value=self.pool)):
            patched.start()
            self.addCleanup(patched.stop)

    def find(self, query, use=SEARCH):
        return unified_search.search(ME, query, use=use, kinds=["memory"], top_n=5)

    def test_without_a_key_of_their_own_the_words_answer_and_no_platform_key_is_taken(self):
        self.stored[(THEM, "VOYAGE")] = "another customer's"
        for use in (SEARCH, TOOL, RECALL):
            with self.subTest(use):
                answer = self.find("blood pressure plan", use)
                self.assertEqual(([(f.key, f.match) for f in answer.found], answer.mode, answer.part_failed),
                                 ([("MEM#1", "keyword")], "keyword_only", False))
                self.assertEqual(self.find("slate", use).found, [])
        self.assertEqual((self.index.vendor.asked, self.pool.mock_calls), ([], []))
        self.assertEqual(self.counts.of("rag_target_unreadable_total"), [])

    def test_with_only_a_platform_cluster_no_question_is_embedded(self):
        self.stored[(ME, "VOYAGE")] = "own"
        missing = VectorDBNotConfigured(ME, "cluster-1")
        with patch.object(unified_search, "_has_cluster", self.has_cluster), patch("graph.vector_db_endpoints.install"), \
                patch("encoding_library.utils.vector_db.get_zilliz_credentials", side_effect=missing):
            answer = self.find("blood pressure plan")
        self.assertEqual(([(f.key, f.match) for f in answer.found], answer.mode, answer.part_failed),
                         ([("MEM#1", "keyword")], "keyword_only", False))
        self.assertEqual(self.index.vendor.asked, [])

    def test_with_a_key_of_the_second_vendor_only_that_vendors_model_is_asked(self):
        self.stored[(ME, "OPENAI")] = "own"
        answer = self.find("slate")
        self.assertEqual(([f.key for f in answer.found], answer.mode, answer.part_failed), (["MEM#2"], "hybrid", False))
        self.assertEqual((self.index.vendor.asked, self.pool.mock_calls), ([(SMALL.id, "own")], []))


class _Cluster:
    """A cluster with the collections of the items and no rows; it keeps whose it is and what it was asked."""

    def __init__(self, customer, asked):
        self._customer, self._asked = customer, asked

    def __getattr__(self, name):
        answers = {"list_collections": ["parts_voyage_4_large", "instructions_voyage_4_large"], "search": [[]], "query": [],
                   "describe_collection": {"description": ""}, "has_collection": True}

        def call(*args, **kwargs):
            self._asked.append((self._customer, name))
            return answers[name]

        return call


class SharersClustersTest(unittest.TestCase):
    """Items others shared are found by words: no cluster but the searcher's is opened, whatever state it is in."""
    SHARERS = [f"CU-SHARER-{n}" for n in range(150)]

    def setUp(self):
        self.index, self.opened, self.asked = Index(), [], []
        self.index.key_for(ME)
        self.index.rag.vectors = ZillizVectors(self.cluster_of, undescribed_model=unified_search.UNDESCRIBED_MODEL)
        self.shared = {customer: [("part", f"PRT-{customer}")] for customer in self.SHARERS}
        for customer in (ME, *self.SHARERS):
            self.index.add(customer, "part", f"PRT-{customer}", "blood pressure plan")

    def cluster_of(self, customer):
        """A sharer's would hang, and has no database; it is enough that nobody asks for it."""
        self.opened.append(customer)
        if customer != ME:
            raise VectorDBNotConfigured(customer)
        return _Cluster(customer, self.asked)

    def test_search_tool_and_recall_open_the_searchers_only(self):
        self.index.installed(self, answers="search,tool,recall")
        for use in unified_search.USES:
            for asked in ({"shared": self.shared}, {"only": {**self.shared, ME: [("part", f"PRT-{ME}")]}}):
                with self.subTest(use=use, asked=sorted(asked)):
                    self.opened.clear()
                    answer = unified_search.search(ME, "blood pressure plan", use=use, kinds=["part"], top_n=20, **asked)
                    self.assertEqual((len(answer.found), {f.match for f in answer.found}, answer.part_failed), (20, {"keyword"}, False))
                    self.assertGreater(len({f.owner for f in answer.found}), 1)
                    nothing = unified_search.search(ME, "marble", use=use, kinds=["part"], top_n=20, **asked)
                    self.assertEqual((nothing.found, nothing.part_failed), ([], False))
                    self.assertEqual(set(self.opened), {ME})
        self.assertEqual({customer for customer, _ in self.asked}, {ME})
        self.assertEqual({key for _, key in self.index.vendor.asked}, {f"{ME}-key"})

    def test_the_comparison_opens_the_searchers_only(self):
        self.index.installed(self, compares="search,tool,recall")
        counts = _Counts(self)
        for use in unified_search.USES:
            unified_search.compare(ME, "blood pressure plan", [], use=use, embedded={LARGE.id: at(1.0)}, kinds=["part"], top_n=20,
                                   shared=self.shared)
            unified_search._comparing.pool.shutdown(wait=True)
            unified_search._comparing = None
        self.assertEqual([labels["result"] for _, labels in counts.of("rag_compare_total")], ["ok"] * 3)
        self.assertEqual((set(self.opened), self.index.vendor.asked), ({ME}, []))


class CompareTest(unittest.TestCase):
    EMBEDDED = {LARGE.id: [1.0, 0.0]}

    def setUp(self):
        self.counts = _Counts(self)
        self.index = Index().installed(self, compares="search")

    def compare(self, before=(), embedded=None, **asked):
        asked = {"use": SEARCH, "kinds": unified_search.KINDS, "top_n": 10, **asked}
        unified_search.compare(ME, "blood pressure plan", list(before),
                               embedded=self.EMBEDDED if embedded is None else embedded, **asked)

    def finish(self):
        """Every comparison begun so far is over."""
        unified_search._comparing.pool.shutdown(wait=True)

    def test_what_differs_is_counted_and_nothing_is_embedded(self):
        self.index.add(ME, "memory", "MEM#kept", "marble lantern", cosine=0.8)
        self.index.add(ME, "memory", "MEM#low", "marble lantern", cosine=0.4)
        self.index.add(ME, "conversation", "MSG-1", "blood pressure plan", cosine=0.9, parent="CON-1")
        self.index.add(ME, "memory", "MEM#added", "blood pressure plan")
        name = LARGE.name
        self.compare([Before("memory", "MEM#low", 0.4, name), Before("conversation", "CON-1", 0.9, name),
                      Before("memory", "MEM#kept", 0.8, name), Before("memory", "MEM#gone", None, name)], per_conversation=True)
        self.finish()
        self.assertEqual({labels["result"]: times for times, labels in self.counts.of("rag_compare_hits_total")},
                         {"kept": 2, "below_floor": 1, "lost": 1, "added": 1})
        self.assertEqual(self.counts.of("rag_compare_first_total"), [(1, {"policy": SEARCH, "result": "below_floor"})])
        self.assertEqual(self.counts.of("rag_compare_total"), [(1, {"policy": SEARCH, "result": "ok", "code": ""})])
        self.assertEqual(self.index.vendor.asked, [])

    def test_a_model_the_answer_was_not_embedded_in_is_not_paid_for(self):
        self.index.add(ME, "memory", "MEM#old", "marble lantern", cosine=0.8, spec=SMALL)
        self.compare([Before("memory", "MEM#old", 0.8, SMALL.name)])
        self.compare([Before("memory", "MEM#old", 0.8, SMALL.name)], embedded={**self.EMBEDDED, SMALL.id: [1.0, 0.0]})
        self.finish()
        self.assertEqual(sorted(labels["result"] for _, labels in self.counts.of("rag_compare_hits_total")), ["kept", "lost"])
        self.assertEqual(self.index.vendor.asked, [])

    def test_the_answer_waits_for_no_comparison_and_only_so_many_run(self):
        going, may_end = threading.Event(), threading.Event()
        self.addCleanup(may_end.set)

        def slow(*args, **kwargs):
            going.set()
            may_end.wait(10)
            raise ConnectionError("the text index is away")

        self.index.rag.search = slow
        with patch.dict("os.environ", {"RAG_COMPARE_PARALLEL": "1"}):
            started = time.monotonic()
            self.compare()
            self.assertTrue(going.wait(5))
            self.compare()
            self.assertLess(time.monotonic() - started, 5)
            self.assertEqual([labels["result"] for _, labels in self.counts.of("rag_compare_total")], ["skipped"])
            may_end.set()
            self.finish()
        self.assertEqual(self.counts.of("rag_compare_total")[1:],
                         [(1, {"policy": SEARCH, "result": "failed", "code": "ConnectionError"})])

    def test_it_never_fails_the_answer(self):
        with patch.object(unified_search, "_compare_slots", side_effect=RuntimeError("no more threads")):
            self.compare()

    def test_its_log_has_numbers_only(self):
        self.index.add(ME, "memory", "MEM#secret", "blood pressure plan", cosine=0.8)
        with self.assertLogs(unified_search.logger, logging.INFO) as logs:
            self.compare([Before("memory", "MEM#secret", 0.8, LARGE.name)])
            self.finish()
        for private in ("blood", "MEM#", ME):
            self.assertNotIn(private, "".join(logs.output))

    def test_a_use_that_is_not_named_is_not_compared(self):
        self.compare(use=TOOL)
        self.assertIsNone(unified_search._comparing)


if __name__ == "__main__":
    unittest.main()
