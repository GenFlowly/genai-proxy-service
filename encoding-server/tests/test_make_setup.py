"""postgres/make_setup.py: the files the owner sets a stage's search database up with."""
import base64
import contextlib
import hashlib
import hmac
import importlib.util
import io
import json
import re
import shutil
import socket
import tempfile
import unittest
from pathlib import Path
from unittest import mock

POSTGRES = Path(__file__).resolve().parents[1] / "postgres"
PROJECT, POOLER = "abcdefghijklmnopqrst", "aws-0-us-east-1.pooler.supabase.com"
ADDRESS = f"postgresql://postgres.{PROJECT}:[YOUR-PASSWORD]@{POOLER}:6543/postgres"
CERTIFICATE = (POSTGRES / "supabase-ca.crt").read_text()
ROLES = ("rag_writer", "rag_reader")


def script():
    spec = importlib.util.spec_from_file_location("make_setup", POSTGRES / "make_setup.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MakeSetupTest(unittest.TestCase):
    def setUp(self):
        self.module = script()
        self.home = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.home)
        self.folder = self.home / "rag-setup-development"

    def run_it(self, *arguments, address=ADDRESS, look_at=None):
        """(exit code, everything it said)"""
        said = io.StringIO()
        with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said), \
                mock.patch("builtins.input", return_value=address), \
                mock.patch.object(self.module.tempfile, "gettempdir", return_value=str(self.home)), \
                mock.patch.object(self.module, "look_at", look_at or mock.Mock()) as looked:
            code = self.module.main(arguments or ["development"])
        self.looked = looked
        return code, said.getvalue()

    def made(self, name):
        return (self.folder / name).read_text()

    def password(self, address):
        return address.split(":")[2].split("@")[0]

    def test_it_says_which_project_the_sql_is_for(self):
        self.assertIn(PROJECT, self.run_it()[1])

    def test_each_stages_list_in_the_guide_is_whole_and_names_no_other_stage(self):
        guide = (POSTGRES / "README.md").read_text()
        development, production = guide.index("\n## Development\n"), guide.index("\n## Production\n")
        for stage, other, part in (("development", "production", guide[development:production]),
                                   ("production", "development", guide[production:guide.index("\n## If a step fails")])):
            with self.subTest(stage):
                self.assertNotIn(other, part.lower())
                self.assertEqual([str(n) for n in range(1, 14)], re.findall(r"^\*\*(\d+)\. ", part, re.M))
                for name in ("supabase.sql", "aws.json", "github-dsn.txt", "github-ca.txt"):
                    self.assertIn(f"rag-setup-{stage}/{name}", part)

    def test_the_verifier_is_the_one_of_rfc_7677(self):
        """The example's client proof, made from the stored key alone."""
        _, _, keys = self.module.verifier("pencil", base64.b64decode("W22ZaJ0SNY7soEsUEjb6gQ==")).split("$")
        stored, server = (base64.b64decode(key) for key in keys.split(":"))
        nonce = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0"
        said = f"n=user,r=rOprNGfwEbeRWgbNEkqO,r={nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r={nonce}".encode()
        proof = base64.b64decode("dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=")
        signature = hmac.digest(stored, said, "sha256")
        client_key = bytes(a ^ b for a, b in zip(proof, signature))
        self.assertEqual(stored, hashlib.sha256(client_key).digest())
        self.assertEqual("6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=",
                         base64.b64encode(hmac.digest(server, said, "sha256")).decode())

    def test_the_parameter_is_the_writers_and_the_github_secret_the_readers(self):
        self.assertEqual(0, self.run_it()[0])
        parameter = json.loads(self.made("aws.json"))
        self.assertEqual({"dsn", "sslRootCert"}, set(parameter))
        self.assertEqual([CERTIFICATE] * 2, [parameter["sslRootCert"], self.made("github-ca.txt")])
        for role, address in (("rag_writer", parameter["dsn"]), ("rag_reader", self.made("github-dsn.txt"))):
            self.assertRegex(address, rf"^postgresql://{role}\.{PROJECT}:[0-9a-f]{{48}}@{POOLER}:6543/postgres"
                                      r"\?sslmode=verify-full$")
        self.assertNotEqual(self.password(parameter["dsn"]), self.password(self.made("github-dsn.txt")))
        self.looked.assert_called_once_with(POOLER, CERTIFICATE)

    def test_the_parameter_fits_into_the_free_kind(self):
        self.run_it()
        self.assertLessEqual(len(self.made("aws.json").encode()), 4096)
        self.module.CERTIFICATE = self.home / "chain.crt"
        self.module.CERTIFICATE.write_text(CERTIFICATE * 3)
        code, said = self.run_it("production")
        self.assertEqual((1, True), (code, "one certificate only" in said))
        self.assertFalse((self.home / "rag-setup-production").exists())

    def test_no_password_is_printed_or_in_the_statements_and_the_files_are_the_owners_alone(self):
        _, said = self.run_it()
        statements = self.made("supabase.sql")
        self.assertTrue(statements.startswith((POSTGRES / "setup.sql").read_text()))
        for role, address in zip(ROLES, (json.loads(self.made("aws.json"))["dsn"], self.made("github-dsn.txt"))):
            self.assertNotIn(self.password(address), said + statements)
            self.assertIn(f"ALTER ROLE {role} PASSWORD 'SCRAM-SHA-256$4096:", statements)
        self.assertEqual(0o700, self.folder.stat().st_mode & 0o777)
        self.assertEqual({0o600}, {file.stat().st_mode & 0o777 for file in self.folder.iterdir()})

    def test_the_password_in_a_pasted_address_goes_nowhere(self):
        code, said = self.run_it(address=ADDRESS.replace("[YOUR-PASSWORD]", "hunter:2@x"))
        self.assertEqual(0, code)
        self.assertNotIn("hunter", said + "".join(file.read_text() for file in self.folder.iterdir()))

    def test_files_of_an_earlier_start_are_not_replaced(self):
        self.run_it()
        before = self.made("aws.json")
        code, said = self.run_it()
        self.assertEqual((1, before), (code, self.made("aws.json")))
        self.assertIn(f"rm -r {self.folder}", said)

    def test_what_is_not_the_poolers_address_or_a_stage_is_refused(self):
        for address in ("", POOLER, f"postgresql://postgres:x@db.{PROJECT}.supabase.co:5432/postgres",
                        ADDRESS.replace(PROJECT, "x'; DROP ROLE a; --"), ADDRESS.replace("supabase.com", "example.com"),
                        ADDRESS.replace("supabase.com", "supabase.com.example.com")):
            with self.subTest(address):
                code, said = self.run_it(address=address)
                self.assertEqual((1, True), (code, "Stopped, nothing was made." in said))
        for arguments in (["staging"], ["development", "production"]):
            self.assertEqual(2, self.run_it(*arguments)[0])
        self.assertEqual([], list(self.home.iterdir()))

    def test_a_server_that_the_certificate_does_not_vouch_for_stops_it(self):
        refused = mock.Mock(side_effect=self.module.Refused("no"))
        self.assertEqual(1, self.run_it(look_at=refused)[0])
        self.assertFalse(self.folder.exists())
        for failure, why in ((self.module.ssl.SSLCertVerificationError(), "does not vouch"), (socket.timeout(), "does not answer")):
            plain = mock.MagicMock()
            plain.__enter__.return_value.recv.return_value = b"S"
            with mock.patch.object(self.module.socket, "create_connection", return_value=plain), \
                    mock.patch.object(self.module.ssl.SSLContext, "wrap_socket", side_effect=failure), \
                    self.assertRaisesRegex(self.module.Refused, why):
                self.module.look_at(POOLER, CERTIFICATE)


if __name__ == "__main__":
    unittest.main()
