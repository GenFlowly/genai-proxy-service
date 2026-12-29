"""PostgresText beyond the port: its schema, its connections, what its errors
say, the index its searches use and who else may read the table."""
import re
import threading
import traceback
import unittest
import uuid
from pathlib import Path
from unittest import mock

import text_fixtures as fx
from conformance.text_index import TRICKY
from encoding_library.adapters import postgres_text, text_common
from encoding_library.adapters.postgres_text import PostgresText
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core import metrics
from encoding_library.core.search import terms as search_terms
from encoding_library.core.types import Chunk, ChunkRef, Doc

SECRET = "hunter2-not-a-real-one"
README = Path(__file__).resolve().parents[1] / "README.md"


def put(index, key, *texts, partition="p", version=1, **fields):
    index.put(Doc(partition, "memory", key, "", version=version, **fields), [Chunk(n, t) for n, t in enumerate(texts)])


def keys(hits):
    return [hit.chunk.ref.key for hit in hits]


class DsnTest(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def _refused(self, dsn):
        with self.assertRaises(TextIndexError) as raised:
            PostgresText.from_dsn(dsn)
        self.assertNotIn(SECRET, "".join(traceback.format_exception(raised.exception)))
        return raised.exception.code

    def test_a_server_elsewhere_needs_a_verified_certificate(self):
        server = f"postgresql://user:{SECRET}@db.example.com:6543/postgres"
        for query in ("", "?sslmode=require", "?sslmode=verify-ca", "?sslmode=disable"):
            self.assertEqual(self._refused(server + query), "postgres_dsn_not_verify_full")
        self.assertIsInstance(PostgresText.from_dsn(server + "?sslmode=verify-full"), PostgresText)

    def test_only_this_machine_is_let_off(self):
        for host in ("localhost", "127.0.0.1", "/var/run/postgresql"):
            self.assertIsInstance(PostgresText.from_dsn(f"host={host} dbname=x"), PostgresText)
        for hosts in ("host=localhost,db.example.com", "host=localhost hostaddr=203.0.113.9", "dbname=x"):
            self.assertEqual(self._refused(f"{hosts} password={SECRET}"), "postgres_dsn_not_verify_full")

    def test_a_dsn_that_cannot_be_read_is_not_repeated(self):
        self.assertEqual(self._refused(f"postgresql://user:{SECRET}@[bad"), "postgres_dsn_invalid")

    def test_a_server_that_does_not_answer(self):
        index = PostgresText.from_dsn(f"postgresql://user:{SECRET}@127.0.0.1:1/x", connect_timeout=2)
        with self.assertRaises(TextIndexError) as raised:
            index.count("p")
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_unavailable", True))
        self.assertNotIn(SECRET, "".join(traceback.format_exception(raised.exception)))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="postgres_text", operation="count"), 1)

    def test_connections_prepare_no_statements(self):
        with mock.patch("psycopg.connect", side_effect=RuntimeError) as connect:
            with self.assertRaises(TextIndexError):
                PostgresText.from_dsn("host=localhost dbname=x", connect_timeout=3).count("p")
        asked = connect.call_args.kwargs
        self.assertEqual((asked["connect_timeout"], asked["prepare_threshold"], asked["autocommit"]), (3, None, True))

    def test_a_server_that_goes_without_a_word_is_noticed_unless_the_dsn_says_otherwise(self):
        for said, expected in (("", (1, 10_000)), (" keepalives=0 tcp_user_timeout=5", (None, None))):
            with mock.patch("psycopg.connect", side_effect=RuntimeError) as connect:
                with self.assertRaises(TextIndexError):
                    PostgresText.from_dsn("host=localhost dbname=x" + said).count("p")
            asked = connect.call_args.kwargs
            self.assertEqual((asked.get("keepalives"), asked.get("tcp_user_timeout")), expected)


@unittest.skipUnless(fx.postgres_dsn(), fx.SKIP_REASON)
class PostgresTextTest(unittest.TestCase):
    def setUp(self):
        self.sandbox = fx.PostgresSandbox()
        self.addCleanup(self.sandbox.close)
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def _index(self, **options) -> PostgresText:
        index = self.sandbox.index(**options)
        index.ensure_schema()
        return index

    # --- schema --------------------------------------------------------------
    def test_the_schema_everyone_shares_is_refused(self):
        for schema in ("public", "Public", "rag; DROP TABLE x", ""):
            with self.subTest(schema), self.assertRaises(ValueError):
                PostgresText(lambda: None, schema=schema)

    def test_two_schemas_keep_apart(self):
        here, there = self._index(), fx.PostgresSandbox()
        self.addCleanup(there.close)
        other = there.index()
        other.ensure_schema()
        put(here, "a", "kettle")
        self.assertEqual((here.count("p"), other.count("p")), (1, 0))

    def test_many_processes_may_make_the_schema_at_once(self):
        failed = []

        def make():
            try:
                self.sandbox.index().ensure_schema()
            except Exception as e:
                failed.append(e)

        threads = [threading.Thread(target=make) for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(failed, [])
        self.assertEqual(self.sandbox.execute(f"SELECT name, version FROM {self.sandbox.schema_table}"),
                         [(postgres_text.DEFAULT_TABLE, postgres_text.SCHEMA_VERSION)])

    def test_the_schema_is_made_once_and_kept(self):
        put(self._index(), "a", "kettle")
        self.assertEqual(keys(self._index().search(["p"], ["kettle"])), ["a"])

    def test_a_newer_schema_is_refused(self):
        self._index()
        self.sandbox.execute(f"UPDATE {self.sandbox.schema_table} SET version = 99")
        with self.assertRaises(TextIndexError) as raised:
            self._index()
        self.assertEqual(raised.exception.code, "text_schema_too_new")

    # --- connections and errors ----------------------------------------------
    def test_an_error_says_its_state_and_nothing_of_the_data(self):
        index = self._index()
        put(index, "a", "kettle")
        self.sandbox.execute(f"ALTER TABLE {self.sandbox.table} ADD CHECK (text NOT LIKE '%secret%')")
        with self.assertRaises(TextIndexError) as raised:
            put(index, "a", "a secret text", version=2)
        self.assertEqual((str(raised.exception), raised.exception.retriable), ("postgres_failed_23514", False))
        self.assertTrue(raised.exception.__suppress_context__)
        self.assertEqual((index.version("p", "memory", "a"), keys(index.search(["p"], ["kettle"]))), (1, ["a"]))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="postgres_text", operation="put"), 1)

    def test_a_call_that_waits_too_long_is_given_up_and_may_be_tried_again(self):
        import psycopg

        self._index()
        index = self.sandbox.index(statement_timeout_ms=150)
        with psycopg.connect(fx.postgres_dsn()) as holder:
            holder.execute(f"LOCK TABLE {self.sandbox.table} IN ACCESS EXCLUSIVE MODE")
            with self.assertRaises(TextIndexError) as raised:
                index.search(["p"], ["kettle"])
            holder.rollback()
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_failed_57014", True))
        self.assertEqual(index.search(["p"], ["kettle"]), [])

    # --- writes --------------------------------------------------------------
    def test_the_latest_version_wins_whatever_order_writers_come_in(self):
        index = self._index()
        failed = []

        def write(version):
            try:
                put(index, "a", f"kettle version{version}", *(["more"] * (version % 3)), version=version)
            except Exception as e:
                failed.append(e)

        threads = [threading.Thread(target=write, args=(version,)) for version in (3, 8, 1, 6, 2, 7, 5, 4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(failed, [])
        self.assertEqual([chunk.text for chunk in index.chunks("p", "memory", "a")], ["kettle version8", "more", "more"])

    def test_a_partition_is_removed_in_batches(self):
        index = self._index(delete_batch=3)
        for n in range(4):
            put(index, f"k{n}", "kettle", "stove")
        put(index, "a", "kettle", partition="other")
        self.assertEqual(index.remove_partition("p"), 8)
        self.assertEqual((index.count("p"), index.count("other")), (0, 1))

    def test_a_short_batch_does_not_end_the_removal(self):
        index = self._index(delete_batch=4)
        for n in range(3):
            put(index, f"k{n}", "kettle", "stove", "teapot")
        name = self.sandbox.table
        # The first row is left where it is, once: a batch then removes fewer rows than it names.
        self.sandbox.execute(f"CREATE SEQUENCE {name}_kept OWNED BY {name}.n")
        self.sandbox.execute(f"CREATE FUNCTION {name}_keep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN"
                             f" IF nextval('{name}_kept') = 1 THEN RETURN NULL; END IF; RETURN OLD; END $$")
        self.addCleanup(self.sandbox.execute, f"DROP FUNCTION {name}_keep() CASCADE")
        self.sandbox.execute(f"CREATE TRIGGER keep BEFORE DELETE ON {name} FOR EACH ROW EXECUTE FUNCTION {name}_keep()")
        self.assertEqual(index.remove_partition("p"), 9)
        self.assertEqual(index.count("p"), 0)

    # --- the index -----------------------------------------------------------
    def test_a_row_holds_the_shared_tokenizer_s_tokens(self):
        index = self._index()
        for n, text in enumerate(TRICKY):
            put(index, f"k{n}", text + " " + text)
        for n, text in enumerate(TRICKY):
            held = dict(self.sandbox.execute(
                f"SELECT l.lexeme, cardinality(l.positions) FROM {self.sandbox.table} c, unnest(c.tsv) l"
                ' WHERE c."key" = %s', (f"k{n}",)))
            tokens = search_terms.tokens(text + " " + text)
            self.assertEqual(held, {token: tokens.count(token) for token in tokens}, text)

    def test_a_search_reads_only_the_postings_of_its_partitions(self):
        index = self._index()
        for n in range(20):
            put(index, f"k{n}", "kettle parse_config", partition=f"p{n % 4}")
        self.sandbox.execute(f"ANALYZE {self.sandbox.table}")
        statement, params = postgres_text._offer_statement(
            self.sandbox.table, text_common.plan(["kettle", "parse"], True, ()))
        params.update(partitions=["p1", "p2"], kinds=None, scopes=None, scope_null=False, parents=None, parent_null=False,
                      keys=["k1"], wanted=5, most=5)
        identifiers = {**params, "keys": None, "longest": "%rse_conf%", "patterns": ["%rse_conf%"], "count": 5}
        for asked, values, condition in ((statement, params, "tsv @@"), (index._sql_idents, identifiers, "idents ~~")):
            plan = "\n".join(row[0] for row in self.sandbox.execute(
                postgres_text._SEARCH_SETTINGS.replace("%s", "'5s'").replace("true", "false") + "; EXPLAIN " + asked,
                values, every=True, client_side=True)[-1])
            self.assertNotIn("Seq Scan", plan)
            conditions = [line for line in plan.splitlines() if "Index Cond" in line and "ARRAY[partition] &&" in line]
            self.assertTrue(conditions, plan)
            self.assertTrue(all(condition in line for line in conditions), plan)

    def test_another_partition_does_not_move_a_ranking(self):
        index = self._index()
        put(index, "a", "kettle kettle word word word", partition="mine")
        put(index, "b", "stove word", partition="mine")
        put(index, "c", "garden", partition="mine")

        def ranked():
            return [(hit.chunk.ref, hit.rank) for hit in index.search(["mine"], ["kettle", "stove"], match_all=False)]

        before = ranked()
        for n in range(10):
            put(index, f"o{n}", "stove " * 30, partition="other")
        self.assertEqual(len(before), 2)
        self.assertEqual(ranked(), before)


@unittest.skipUnless(fx.postgres_dsn(), fx.SKIP_REASON)
class HostedDatabaseTest(unittest.TestCase):
    """A database as a hosted one is (Supabase's): the role that owns the index
    is no superuser, extensions have a schema of their own, and the roles of the
    API get every table by default, one of them past row level security."""

    API_ROLES = {"anon": "", "authenticated": "", "service_role": "BYPASSRLS"}
    OWN_ROLES = ("rag_reader", "rag_writer")

    def setUp(self):
        self.sandbox = fx.PostgresSandbox()
        if self.sandbox.execute("SELECT rolsuper FROM pg_roles WHERE rolname = current_user") != [(True,)]:
            self.skipTest("the test DSN's role cannot make a database and a role")
        self.name = f"rag_test_{uuid.uuid4().hex[:8]}"
        self.api_roles = [f"{self.name}_{role}" for role in self.API_ROLES]
        self.own_roles = [f"{self.name}_{role}" for role in self.OWN_ROLES]
        for role, may in {self.name: "", **dict(zip(self.api_roles, self.API_ROLES.values())),
                          **dict.fromkeys(self.own_roles, "")}.items():
            self.sandbox.execute(f"CREATE ROLE {role} NOLOGIN {may}")
            self.addCleanup(self.sandbox.execute, f"DROP ROLE {role}")
        # Dropped before the roles, with all they own in it.
        self.sandbox.execute(f"CREATE DATABASE {self.name}")
        self.addCleanup(self.sandbox.execute, f"DROP DATABASE {self.name} WITH (FORCE)")
        everyone = ", ".join(self.api_roles)
        self._admin(f"GRANT CREATE ON DATABASE {self.name} TO {self.name}")
        self._admin(f"GRANT USAGE ON SCHEMA public TO {everyone}")
        self._admin(f"ALTER DEFAULT PRIVILEGES FOR ROLE {self.name} IN SCHEMA public GRANT ALL ON TABLES TO {everyone}")
        self._admin("CREATE SCHEMA extensions; CREATE EXTENSION pg_trgm SCHEMA extensions")
        self._admin(f"GRANT USAGE ON SCHEMA extensions TO {self.name}")
        self.index = self._index(self.name)

    def _open(self, role=None):
        import psycopg

        conn = psycopg.connect(fx.postgres_dsn(), dbname=self.name, autocommit=True)
        if role:
            conn.execute(f"SET ROLE {role}")
        return conn

    def _admin(self, statement):
        with self._open() as conn:
            conn.execute(statement)

    def _index(self, role) -> PostgresText:
        index = PostgresText(lambda: self._open(role))
        self.addCleanup(index.close)
        return index

    def _refused(self, role, statement):
        import psycopg

        with self._open(role) as conn, self.assertRaises(psycopg.errors.InsufficientPrivilege, msg=f"{role}: {statement}"):
            conn.execute(statement)

    def _privileges(self) -> set:
        """(name, who) of everything somebody but the owner may do with the schema and what is in it."""
        with self._open() as conn:
            return set(conn.execute("""
                SELECT o.name, coalesce(r.rolname, 'PUBLIC') FROM (
                    SELECT nspname, nspacl, nspowner FROM pg_namespace WHERE nspname = 'rag' UNION ALL
                    SELECT c.relname, c.relacl, c.relowner FROM pg_class c WHERE c.relnamespace = 'rag'::regnamespace
                ) o (name, acl, owner), aclexplode(o.acl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
                WHERE a.grantee <> o.owner""").fetchall())

    # --- who may read it ----------------------------------------------------------
    def _check_nobody_else(self):
        self.index.ensure_schema()
        put(self.index, "a", "kettle parse_config")
        self.assertEqual(keys(self.index.search(["p"], ["kettle"])), ["a"])
        self.assertEqual(self._privileges(), set())
        for role in self.api_roles:
            for statement in ("SELECT text FROM rag.rag_chunks", "DELETE FROM rag.rag_chunks", "TRUNCATE rag.rag_chunks",
                              "SELECT * FROM rag.rag_schema_version", "UPDATE rag.rag_schema_version SET version = 99"):
                self._refused(role, statement)

    def test_the_roles_of_the_api_reach_neither_the_text_nor_the_version(self):
        self._check_nobody_else()

    def test_nor_do_they_when_the_defaults_give_them_everything_everywhere(self):
        for who in (", ".join(self.api_roles), "PUBLIC"):
            for what in ("TABLES", "SCHEMAS"):
                self._admin(f"ALTER DEFAULT PRIVILEGES FOR ROLE {self.name} GRANT ALL ON {what} TO {who}")
        self._check_nobody_else()

    def test_a_table_added_to_a_schema_that_others_may_use_is_not_theirs(self):
        everyone = ", ".join(self.api_roles)
        self._admin(f"CREATE SCHEMA rag; GRANT USAGE, CREATE ON SCHEMA rag TO {self.name}")
        self._admin(f"GRANT USAGE ON SCHEMA rag TO {everyone}")
        self._admin(f"ALTER DEFAULT PRIVILEGES FOR ROLE {self.name} IN SCHEMA rag GRANT ALL ON TABLES TO {everyone}")
        self._admin(f"REVOKE CREATE ON DATABASE {self.name} FROM {self.name}")
        self.index.ensure_schema()
        put(self.index, "a", "kettle")
        self.assertEqual(self._privileges() - {("rag", role) for role in [self.name, *self.api_roles]}, set())
        for role in self.api_roles:
            self._refused(role, "SELECT text FROM rag.rag_chunks")
            self._refused(role, "UPDATE rag.rag_schema_version SET version = 99")

    def test_row_level_security_keeps_a_role_out_that_was_only_granted_the_table(self):
        self.index.ensure_schema()
        put(self.index, "a", "kettle")
        role = self.api_roles[0]
        self._admin(f"GRANT USAGE ON SCHEMA rag TO {role}; GRANT SELECT ON ALL TABLES IN SCHEMA rag TO {role}")
        with self._open(role) as conn:
            for table in ("rag_chunks", "rag_schema_version"):
                self.assertEqual(conn.execute(f"SELECT count(*) FROM rag.{table}").fetchone(), (0,), table)

    # --- a reader and a writer of its own ------------------------------------------
    def _with_the_readme_s_roles(self) -> tuple[PostgresText, PostgresText]:
        """The SQL block of README.md, run as the owner; only the roles' names are the test's."""
        granted, = re.findall(r"^```sql\n(.*?)^```$", README.read_text(encoding="utf-8"), re.MULTILINE | re.DOTALL)
        for role, name in zip(self.OWN_ROLES, self.own_roles):
            granted = re.sub(rf"\b{role}\b", name, granted)
        with self._open(self.name) as conn:
            conn.execute(granted)
        return tuple(self._index(name) for name in self.own_roles)

    def test_a_reader_and_a_writer_get_what_the_readme_says_and_no_more(self):
        self.index.ensure_schema()
        put(self.index, "a", "kettle parse_config")
        reader, writer = self._with_the_readme_s_roles()
        for role in (reader, writer):
            put(self.index, "a", "kettle parse_config", version=9)
            self.assertEqual(keys(role.search(["p"], ["kettle"], identifier_words=["rse_conf"])), ["a"])
            self.assertEqual((role.count("p"), role.version("p", "memory", "a"), role.items("p", "memory")), (1, 9, [("a", 9)]))
            self.assertEqual([chunk.text for chunk in role.get([ChunkRef("p", "memory", "a", 0)])], ["kettle parse_config"])
            self.assertEqual(len(role.chunks("p", "memory", "a")), 1)
        for refused in (lambda: put(reader, "b", "stove"), lambda: reader.remove("p", "memory", "a"),
                        lambda: reader.remove_partition("p"), reader.ensure_schema, writer.ensure_schema):
            with self.assertRaises(TextIndexError) as raised:
                refused()
            self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_failed_42501", False))
        put(writer, "a", "stove", "garden", version=10)
        put(writer, "b", "stove")
        self.assertEqual(keys(reader.search(["p"], ["stove"])), ["a", "b"])
        self.assertEqual((writer.remove("p", "memory", "b"), writer.remove_partition("p"), self.index.count("p")), (1, 2, 0))
        for name in self.own_roles:
            for statement in ("SELECT * FROM rag.rag_schema_version", "UPDATE rag.rag_chunks SET text = ''",
                              "CREATE TABLE rag.more (n integer)"):
                self._refused(name, statement)

    def test_what_was_granted_stays_when_the_schema_is_ensured_again(self):
        self.index.ensure_schema()
        reader, writer = self._with_the_readme_s_roles()
        granted = self._privileges()
        self._index(self.name).ensure_schema()
        self.assertEqual(self._privileges(), granted)
        put(writer, "a", "kettle")
        self.assertEqual(keys(reader.search(["p"], ["kettle"])), ["a"])

    # --- the schema ----------------------------------------------------------------
    def test_the_trigram_extension_is_found_in_the_schema_it_is_in(self):
        self.index.ensure_schema()
        put(self.index, "a", "kettle parse_config")
        self.assertEqual(keys(self.index.search(["p"], [], identifier_words=["rse_conf"])), ["a"])

    def test_a_role_that_may_not_add_the_extension_is_told_which_one_is_missing(self):
        self._admin("DROP EXTENSION pg_trgm")
        self._admin(f"CREATE SCHEMA rag; GRANT USAGE, CREATE ON SCHEMA rag TO {self.name}")
        self._admin(f"REVOKE CREATE ON DATABASE {self.name} FROM {self.name}")
        with self.assertRaises(TextIndexError) as raised:
            self.index.ensure_schema()
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("postgres_trgm_unavailable", False))
        with self._open() as conn:
            made = conn.execute("SELECT count(*) FROM pg_tables WHERE schemaname IN ('public', 'rag')").fetchone()
        self.assertEqual(made, (0,))


if __name__ == "__main__":
    unittest.main()
