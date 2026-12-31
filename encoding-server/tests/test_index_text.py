"""How the Lambdas reach the text index: from an encrypted parameter, with the
server verified, and with what each role may do there and no more."""
import json
import os
import stat
import unittest
from pathlib import Path
from unittest import mock

from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core.types import Chunk, Doc
from handlers import index_schema_lambda
from services import index_text
from tests.index_env import HostedPostgres, needs_index_packages, needs_postgres

SETUP = Path(index_schema_lambda.GRANTS).with_name("setup.sql")
SETTINGS = {"RAG_TEXT_INDEX": "postgres", "RAG_VECTORS": "zilliz", "RAG_RECORDS": "dynamo",
            index_text.PARAMETER_ENV: "the-parameter"}
PASSWORD = "pw-that-must-not-show"
REMOTE = f"postgresql://rag_writer:{PASSWORD}@db.example.com:6543/postgres"


class Parameters:
    class exceptions:
        class ParameterNotFound(Exception):
            pass

    def __init__(self, value=None):
        self.value = value

    def get_parameter(self, Name, WithDecryption):
        assert (Name, WithDecryption) == ("the-parameter", True)
        if self.value is None:
            raise self.exceptions.ParameterNotFound()
        return {"Parameter": {"Value": self.value}}


def load(value):
    with mock.patch.dict(os.environ, SETTINGS):
        return index_text.load_config(client=Parameters(value))


class Denied(Exception):
    def __init__(self, code="AccessDeniedException"):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


@needs_index_packages
class LateGrantTest(unittest.TestCase):
    def dsn(self, *answers):
        with mock.patch.object(index_schema_lambda.index_text, "load_config", side_effect=answers) as read, \
                mock.patch.object(index_schema_lambda.time, "sleep") as sleep:
            try:
                return index_schema_lambda._dsn()
            finally:
                self.reads, self.waited = read.call_count, sum(call.args[0] for call in sleep.call_args_list)

    def test_a_right_that_does_not_work_yet_is_waited_for(self):
        self.assertEqual(self.dsn(Denied(), Denied(), mock.Mock(postgres_dsn="there")), "there")
        self.assertEqual(self.reads, 3)

    def test_a_right_that_never_comes_fails_after_a_minute(self):
        with self.assertRaises(Denied):
            self.dsn(*[Denied()] * 100)
        self.assertLessEqual(self.waited, 60)

    def test_nothing_else_is_waited_for(self):
        for error in (index_text.NotConfigured(), Denied("ThrottlingException")):
            with self.subTest(error), self.assertRaises(type(error)):
                self.dsn(error)
            self.assertEqual((self.reads, self.waited), (1, 0))


@needs_index_packages
class ParameterTest(unittest.TestCase):
    def test_a_parameter_that_is_not_there_is_not_configured(self):
        for value in (None, "", "  "):
            with self.subTest(value), self.assertRaises(index_text.NotConfigured):
                load(value)

    def test_an_environment_that_names_no_parameter_is_not_configured(self):
        with mock.patch.dict(os.environ, {index_text.PARAMETER_ENV: ""}), self.assertRaises(index_text.NotConfigured):
            index_text.load_config(client=Parameters("{}"))

    def test_a_parameter_of_another_shape_is_refused_and_not_quoted(self):
        for value in (PASSWORD, f'["{PASSWORD}"]', json.dumps({"url": PASSWORD}), json.dumps({"dsn": ""}),
                      json.dumps({"dsn": REMOTE, "sslRootCert": 3}), json.dumps({"dsn": f"{PASSWORD} = = ", "sslRootCert": "x"})):
            with self.subTest(value), self.assertRaises(TextIndexError) as refused:
                load(value)
            self.assertNotIn(PASSWORD, str(refused.exception))
            self.assertIsNone(refused.exception.__cause__)

    def test_the_ca_is_in_a_file_of_this_process_and_named_in_the_address(self):
        from psycopg.conninfo import conninfo_to_dict

        dsn = load(json.dumps({"dsn": f"{REMOTE}?sslmode=verify-full", "sslRootCert": "a certificate"})).postgres_dsn
        parts = conninfo_to_dict(dsn)
        self.assertEqual((parts["sslmode"], parts["host"], parts["password"]), ("verify-full", "db.example.com", PASSWORD))
        self.assertEqual(Path(parts["sslrootcert"]).read_text(), "a certificate")
        self.assertEqual(stat.S_IMODE(os.stat(parts["sslrootcert"]).st_mode), 0o600)

    def test_an_address_that_does_not_verify_the_server_is_refused(self):
        for mode in ("", "?sslmode=require", "?sslmode=verify-ca", "?sslmode=disable"):
            config = load(json.dumps({"dsn": REMOTE + mode}))
            with self.subTest(mode), self.assertRaises(TextIndexError) as refused:
                index_text.open_text(config)
            self.assertEqual(str(refused.exception), "postgres_dsn_not_verify_full")


class SchemaHandlerTest(unittest.TestCase):
    """What the deploy is told."""

    def call(self, event, *, dsn=None, failure=None, status="UPDATE_IN_PROGRESS"):
        cloudformation = mock.Mock()
        cloudformation.describe_stacks.return_value = {"Stacks": [{"StackStatus": status}]}
        loaded = mock.Mock(side_effect=index_text.NotConfigured()) if dsn is None else mock.Mock(postgres_dsn=dsn)
        config = loaded if dsn is None else mock.Mock(return_value=loaded)
        with mock.patch.object(index_schema_lambda.index_text, "load_config", config), \
                mock.patch.object(index_schema_lambda, "ensure_schema", side_effect=failure) as ensure, \
                mock.patch("boto3.client", return_value=cloudformation):
            return index_schema_lambda.handler(event, None), ensure

    def test_a_deploy_before_the_parameter_is_there_goes_on_and_says_so(self):
        with self.assertLogs("handlers.index_schema_lambda", "WARNING") as logs:
            answer, ensure = self.call({"RequestType": "Create", "StackId": "s"})
        self.assertEqual(answer, {"Data": {"result": "not_configured"}})
        self.assertIn("not_configured", logs.output[0])
        ensure.assert_not_called()

    def test_a_deploy_and_a_call_by_hand_make_the_tables(self):
        for event in ({"RequestType": "Create", "StackId": "s"}, {"RequestType": "Update", "StackId": "s"}, {}, None):
            with self.subTest(event):
                answer, ensure = self.call(event, dsn="the address")
                self.assertEqual(answer, {"Data": {"result": "ready"}})
                ensure.assert_called_once_with("the address")

    def test_nothing_is_done_when_the_stack_is_deleted_or_rolls_back(self):
        answer, ensure = self.call({"RequestType": "Delete", "StackId": "s"}, dsn="the address")
        self.assertEqual(answer, {})
        ensure.assert_not_called()
        for status in ("UPDATE_ROLLBACK_IN_PROGRESS", "ROLLBACK_IN_PROGRESS"):
            answer, ensure = self.call({"RequestType": "Update", "StackId": "s"}, dsn="the address", status=status)
            self.assertEqual(answer, {"Data": {"result": "rolling_back"}})
            ensure.assert_not_called()

    def test_a_failure_fails_the_deploy_by_its_code(self):
        with self.assertRaisesRegex(TextIndexError, "^postgres_failed_53300$"):
            self.call({"RequestType": "Create", "StackId": "s"}, dsn="d", failure=TextIndexError("postgres_failed_53300"))


@needs_index_packages
@needs_postgres
class RolesTest(unittest.TestCase):
    """setup.sql by hand, then the schema Lambda, on a database like Supabase's."""

    def setUp(self):
        self.hosted = HostedPostgres()
        self.addCleanup(self.hosted.drop)

    def text(self, role):
        index = index_text.open_text(load(json.dumps({"dsn": self.hosted.dsn(role)})))
        self.addCleanup(index.close)
        return index

    def set_up(self):
        for _ in range(2):
            self.hosted.run(self.hosted.ADMIN, SETUP.read_text())
            index_schema_lambda.ensure_schema(self.hosted.dsn("rag_writer"))

    def test_the_writer_writes_and_the_reader_reads_and_does_nothing_more(self):
        import psycopg

        self.set_up()
        writer, reader = self.text("rag_writer"), self.text("rag_reader")
        writer.put(Doc("CU-1", "memory", "MEM#1", "a new kettle", version=1), [Chunk(0, "a new kettle")])
        self.assertEqual([hit.chunk.ref.key for hit in reader.search(["CU-1"], ["kettle"], kinds=["memory"], limit=5)], ["MEM#1"])
        self.assertEqual(reader.search(["CU-2"], ["kettle"], kinds=["memory"], limit=5), [])
        with self.assertRaisesRegex(TextIndexError, "42501"):
            reader.remove("CU-1", "memory", "MEM#1")
        for statement in ("DROP TABLE rag.rag_chunks", "CREATE TABLE rag.mine (a int)", "TRUNCATE rag.rag_chunks",
                          "INSERT INTO rag.rag_chunks SELECT * FROM rag.rag_chunks", "UPDATE rag.rag_chunks SET text = 'x'",
                          "DELETE FROM rag.rag_chunks", "SELECT * FROM rag.rag_schema_version",
                          "INSERT INTO rag.rag_sign_ins VALUES ('x', 'worker', now())", "DELETE FROM rag.rag_sign_ins",
                          "SET ROLE rag_writer", "ALTER ROLE rag_writer PASSWORD 'x'"):
            with self.subTest(statement=statement), self.assertRaises(psycopg.errors.InsufficientPrivilege):
                self.hosted.run("rag_reader", statement)
        self.assertEqual(writer.remove("CU-1", "memory", "MEM#1"), 1)

    def test_each_stage_notes_that_it_writes_here_and_the_reader_sees_it(self):
        def signs_in(stage, role="rag_writer"):
            with mock.patch.dict(os.environ, APP_ENV=stage):
                index_text.sign_in(self.hosted.dsn(role))

        def seen():
            return self.hosted.run("rag_reader", "SELECT stage, who, now() - at < interval '10 s' FROM rag.rag_sign_ins ORDER BY 1")

        self.set_up()
        self.assertEqual(seen(), [])
        signs_in("development")
        signs_in("development")
        self.assertEqual(seen(), [("development", "worker", True)])
        signs_in("production")
        self.assertEqual([stage for stage, _, _ in seen()], ["development", "production"])

        with self.assertRaisesRegex(TextIndexError, "^postgres_sign_in_failed_42501$"):
            signs_in("development", role="rag_reader")

    def test_no_other_role_reads_the_words(self):
        import psycopg

        self.set_up()
        self.hosted.superuser("""DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
            CREATE ROLE service_role LOGIN BYPASSRLS; END IF; END $$""")
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            self.hosted.run("service_role", "SELECT * FROM rag.rag_chunks")

    def test_the_schema_lambda_before_the_setup_fails_by_a_code(self):
        with self.assertRaises(TextIndexError) as failed:
            index_schema_lambda.ensure_schema(self.hosted.dsn("nobody_there"))
        self.assertNotIn("nobody_there", str(failed.exception))

    def test_a_failed_grant_is_a_code(self):
        self.hosted.run(self.hosted.ADMIN, SETUP.read_text())
        with self.assertRaisesRegex(TextIndexError, "^postgres_grants_failed_42P01$"):
            index_schema_lambda._grant(self.hosted.dsn("rag_writer"))


if __name__ == "__main__":
    unittest.main()
