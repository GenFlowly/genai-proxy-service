"""postgres/make_credentials.py: what the owner sets the roles' passwords with."""
import base64
import contextlib
import hashlib
import hmac
import importlib.util
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "postgres" / "make_credentials.py"
PROJECT, POOLER = "abcdefghijklmnopqrst", "aws-0-us-east-1.pooler.supabase.com"
CERTIFICATE = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"


def script():
    spec = importlib.util.spec_from_file_location("make_credentials", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MakeCredentialsTest(unittest.TestCase):
    def setUp(self):
        self.module = script()
        self.home = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.home)
        self.ca = self.home / "ca.crt"
        self.ca.write_text(CERTIFICATE)

    def run_it(self, *more, project=PROJECT, pooler=POOLER):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(0, self.module.main(["--project", project, "--pooler", pooler, "--ca", str(self.ca), *more]))
        folder = Path(out.getvalue().strip())
        self.addCleanup(shutil.rmtree, folder)
        return folder, out.getvalue()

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

    def test_each_role_has_a_secret_the_lambdas_take(self):
        folder, _ = self.run_it()
        passwords = set()
        for role in ("rag_owner", "rag_writer", "rag_reader"):
            secret = json.loads((folder / f"{role}.json").read_text())
            self.assertEqual({"dsn", "sslRootCert"}, set(secret))
            self.assertEqual(CERTIFICATE, secret["sslRootCert"])
            self.assertRegex(secret["dsn"], rf"^postgresql://{role}\.{PROJECT}:[0-9a-f]{{48}}@{POOLER}:6543/postgres"
                                            r"\?sslmode=verify-full$")
            self.assertEqual(secret["dsn"], (folder / f"{role}.txt").read_text())
            passwords.add(secret["dsn"].split(":")[2].split("@")[0])
        self.assertEqual(3, len(passwords))

    def test_no_password_is_printed_or_in_the_statements_and_the_files_are_the_owners_alone(self):
        folder, printed = self.run_it()
        statements = (folder / "passwords.sql").read_text()
        for role in self.module.ROLES:
            password = (folder / f"{role}.txt").read_text().split(":")[2].split("@")[0]
            self.assertNotIn(password, printed + statements)
            self.assertIn(f"ALTER ROLE {role} PASSWORD 'SCRAM-SHA-256$4096:", statements)
        self.assertEqual(0o700, folder.stat().st_mode & 0o777)
        self.assertEqual({0o600}, {file.stat().st_mode & 0o777 for file in folder.iterdir()})

    def test_one_role_alone(self):
        folder, _ = self.run_it("rag_reader")
        self.assertEqual(["passwords.sql", "rag_reader.json", "rag_reader.txt"], sorted(file.name for file in folder.iterdir()))
        self.assertEqual(1, (folder / "passwords.sql").read_text().count("ALTER ROLE"))

    def test_what_is_not_an_address_a_role_or_a_certificate_is_refused(self):
        wrong = self.home / "wrong.crt"
        wrong.write_text("<html>")
        for arguments in (["--project", "x'; DROP"], ["--pooler", f"postgresql://{POOLER}:6543"], ["--ca", str(wrong)],
                          ["--ca", str(self.home / "none")], ["postgres"]):
            with self.subTest(arguments=arguments), contextlib.redirect_stderr(io.StringIO()), \
                    self.assertRaises(SystemExit) as refused:
                self.run_it(*arguments)
            self.assertEqual(2, refused.exception.code)


if __name__ == "__main__":
    unittest.main()
