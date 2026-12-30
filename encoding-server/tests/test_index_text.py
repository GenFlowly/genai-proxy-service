"""How the Lambdas reach the text index: from a secret, with the server
verified, and with what each role may do there and no more."""
import importlib.util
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
SWITCH = Path(__file__).resolve().parents[2] / "genai-engine" / "deploy" / "index_switch.py"
SETTINGS = {"RAG_TEXT_INDEX": "postgres", "RAG_VECTORS": "zilliz", "RAG_RECORDS": "dynamo",
            index_text.SECRET_ENV: "the-secret"}
PASSWORD = "pw-that-must-not-show"
REMOTE = f"postgresql://rag_writer:{PASSWORD}@db.example.com:6543/postgres"


class Secrets:
    class exceptions:
        class ResourceNotFoundException(Exception):
            pass

    def __init__(self, value=None):
        self.value = value

    def get_secret_value(self, SecretId):
        assert SecretId == "the-secret"
        if self.value is None:
            raise self.exceptions.ResourceNotFoundException()
        return {"SecretString": self.value}


def load(value):
    with mock.patch.dict(os.environ, SETTINGS):
        return index_text.load_config(client=Secrets(value))


@needs_index_packages
class SecretTest(unittest.TestCase):
    def test_a_secret_without_a_value_is_not_configured(self):
        for value in (None, "", "  "):
            with self.subTest(value), self.assertRaises(index_text.NotConfigured):
                load(value)

    def test_an_environment_that_names_no_secret_is_not_configured(self):
        with mock.patch.dict(os.environ, {index_text.SECRET_ENV: ""}), self.assertRaises(index_text.NotConfigured):
            index_text.load_config(client=Secrets("{}"))

    def test_a_secret_of_another_shape_is_refused_and_not_quoted(self):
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

    def test_a_deploy_before_the_secret_has_a_value_goes_on_and_says_so(self):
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
            index_schema_lambda.ensure_schema(self.hosted.dsn("rag_owner"))

    def test_the_writer_writes_the_reader_reads_and_neither_does_more(self):
        import psycopg

        self.set_up()
        writer, reader = self.text("rag_writer"), self.text("rag_reader")
        writer.put(Doc("CU-1", "memory", "MEM#1", "a new kettle", version=1), [Chunk(0, "a new kettle")])
        self.assertEqual([hit.chunk.ref.key for hit in reader.search(["CU-1"], ["kettle"], kinds=["memory"], limit=5)], ["MEM#1"])
        self.assertEqual(reader.search(["CU-2"], ["kettle"], kinds=["memory"], limit=5), [])
        with self.assertRaisesRegex(TextIndexError, "42501"):
            reader.remove("CU-1", "memory", "MEM#1")
        for role in ("rag_writer", "rag_reader"):
            for statement in ("DROP TABLE rag.rag_chunks", "CREATE TABLE rag.mine (a int)", "TRUNCATE rag.rag_chunks",
                              "UPDATE rag.rag_chunks SET text = 'x'", "SELECT * FROM rag.rag_schema_version"):
                with self.subTest(role, statement=statement), self.assertRaises(psycopg.errors.InsufficientPrivilege):
                    self.hosted.run(role, statement)
        self.assertEqual(writer.remove("CU-1", "memory", "MEM#1"), 1)

    def test_each_stages_lambdas_note_their_sign_in_and_the_deploy_reads_it_as_the_reader(self):
        import psycopg

        spec = importlib.util.spec_from_file_location("index_switch", SWITCH)
        switch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(switch)

        def asked(stage, role="rag_reader"):
            with mock.patch.dict(os.environ, STAGE=stage):
                return [int(number) for number in self.hosted.run(role, switch.sign_ins())[0][0].split()]

        def signs_in(stage, who, role="rag_writer"):
            with mock.patch.dict(os.environ, APP_ENV=stage):
                return index_text.sign_in(self.hosted.dsn(role), who)

        self.hosted.run(self.hosted.ADMIN, SETUP.read_text())
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            asked("development")
        self.set_up()
        self.assertEqual(asked("development"), [-1, -1, 0])
        self.assertIsNone(signs_in("development", index_text.WORKER))
        self.assertEqual(asked("development")[1:], [-1, 0])
        self.assertLess(signs_in("development", index_text.INDEXER), 10)
        self.assertLess(signs_in("development", index_text.WORKER), 10)
        worker, indexer, others = asked("development")
        self.assertTrue(0 <= worker < 10 and 0 <= indexer < 10 and others == 0)
        # The other stage was given this one's address.
        self.assertEqual(asked("production"), [-1, -1, 2])
        self.assertIsNone(signs_in("production", index_text.WORKER))
        self.assertEqual((asked("development")[2], asked("production")[2]), (1, 2))
        self.hosted.superuser("UPDATE rag.rag_sign_ins SET at = now() - interval '3 hours' WHERE stage = 'production'")
        self.assertEqual(asked("development")[2], 0)
        self.assertGreater(asked("production")[0], switch.LATELY_SECONDS)

        with self.assertRaisesRegex(TextIndexError, "^postgres_sign_in_failed_42501$"):
            signs_in("development", index_text.WORKER, role="rag_reader")
        for role in ("rag_reader", "rag_writer"):
            with self.subTest(role), self.assertRaises(psycopg.errors.InsufficientPrivilege):
                self.hosted.run(role, "DELETE FROM rag.rag_sign_ins")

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
            index_schema_lambda._grant(self.hosted.dsn("rag_owner"))


if __name__ == "__main__":
    unittest.main()
