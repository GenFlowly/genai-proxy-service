"""What a whole run says of the modules that run in the sidecar's sandbox, each counted as one test there."""
import contextlib
import io
import subprocess
import unittest
from unittest.mock import patch

from hosts.mac.tests import sandbox

NAME = "hosts.mac.tests.test_sync_somewhere"


def outcome(stderr: str, returncode: int = 0) -> tuple[unittest.TestResult, str]:
    """The test that stands for a module whose own run ended like this, and what it printed."""
    result, printed = unittest.TestResult(), io.StringIO()
    done = subprocess.CompletedProcess([], returncode, "", stderr)
    with patch.object(sandbox.subprocess, "run", return_value=done), contextlib.redirect_stderr(printed):
        sandbox.whole_module(NAME)(None, None, None).run(result)
    return result, printed.getvalue()


def end(tests: int, ok: str = "OK") -> str:
    return f"..\n{'-' * 70}\nRan {tests} test{'' if tests == 1 else 's'} in 1.234s\n\n{ok}\n"


class SandboxedModuleTest(unittest.TestCase):
    def test_a_whole_run_shows_what_each_modules_own_run_counted(self):
        for stderr, said in (
            (end(12), "Ran 12 tests in 1.234s, OK"),
            (end(12, "OK (skipped=3)"), "Ran 12 tests in 1.234s, OK (skipped=3)"),
            (end(12, "OK (skipped=3, expected failures=1)"), "Ran 12 tests in 1.234s, OK (skipped=3, expected failures=1)"),
            (f"{end(3)}{end(12)}a late log line\n", "Ran 12 tests in 1.234s, OK"),
        ):
            with self.subTest(said=said):
                result, printed = outcome(stderr)
                self.assertTrue(result.wasSuccessful(), result.failures)
                self.assertEqual(printed.strip(), f"{NAME} in the sandbox: {said}")

    def test_a_module_of_which_nothing_ran_fails(self):
        """SandboxHolds is in every module, so one test, or one that isn't skipped, is none of the module's own."""
        for ended in (end(1), end(12, "OK (skipped=11)"), end(0, "NO TESTS RAN"), "", "Ran 12 tests in 1.234s\n"):
            with self.subTest(ended=ended):
                result, _ = outcome(ended)
                self.assertEqual(result.testsRun, 1)
                self.assertEqual(len(result.failures), 1, result.errors)
                self.assertIn(f"no test of {NAME} ran", result.failures[0][1])

    def test_a_module_that_fails_still_shows_its_own_output(self):
        result, _ = outcome(f"AssertionError: the reason\n{end(12, 'FAILED (failures=1)')}", returncode=1)
        self.assertEqual(len(result.failures), 1, result.errors)
        self.assertIn("the reason", result.failures[0][1])


if __name__ == "__main__":
    unittest.main()
