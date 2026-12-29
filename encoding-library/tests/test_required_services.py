"""RAG_REQUIRE_SERVICES=1 turns a skip into a failure (tests/conftest.py)."""
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

CONFTEST = pathlib.Path(__file__).resolve().parent / "conftest.py"


class RequiredServicesTest(unittest.TestCase):
    def run_pytest(self, body: str, required=None):
        folder = tempfile.mkdtemp(prefix="rag-required-")
        self.addCleanup(shutil.rmtree, folder, ignore_errors=True)
        shutil.copy(CONFTEST, folder)
        (pathlib.Path(folder) / "test_it.py").write_text(textwrap.dedent(body))
        env = {name: value for name, value in os.environ.items() if name != "RAG_REQUIRE_SERVICES"}
        if required is not None:
            env["RAG_REQUIRE_SERVICES"] = required
        return subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", folder], cwd=folder, env=env,
                              capture_output=True, text=True)

    CLASS = """
        import unittest

        @unittest.skipUnless(False, {reason!r})
        class T(unittest.TestCase):
            def test_a(self):
                pass
    """

    def test_a_skipped_class_test_and_module_fail_when_services_are_required(self):
        service = "RAG_TEST_POSTGRES_DSN is not set"
        inside = """
            import unittest

            class T(unittest.TestCase):
                def test_a(self):
                    self.skipTest("RAG_TEST_POSTGRES_DSN is not set")
        """
        module = "import pytest\npytest.importorskip('no_such_module_at_all')\n"
        for body in (self.CLASS.format(reason=service), inside, module):
            with self.subTest(body=body):
                skipped = self.run_pytest(body)
                self.assertNotIn("failed", skipped.stdout)
                self.assertIn("1 skipped", skipped.stdout)
                refused = self.run_pytest(body, required="1")
                self.assertNotEqual(refused.returncode, 0, refused.stdout)
                self.assertIn("RAG_REQUIRE_SERVICES=1 and this was skipped", refused.stdout)

    def test_a_reason_on_the_list_may_still_skip(self):
        done = self.run_pytest(self.CLASS.format(reason="the granite files are not in /models"), required="1")
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assertIn("1 skipped", done.stdout)

    def test_a_run_with_no_skip_passes(self):
        done = self.run_pytest(self.CLASS.format(reason="").replace("skipUnless(False", "skipUnless(True"), required="1")
        self.assertEqual(done.returncode, 0, done.stdout)


if __name__ == "__main__":
    unittest.main()
