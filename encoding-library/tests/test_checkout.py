"""What is only on one machine is missing everywhere else: a pattern of .gitignore can hide a file from the person who adds it."""
import subprocess
import unittest
from pathlib import Path

FOLDER = Path(__file__).resolve().parent.parent


class CheckoutTest(unittest.TestCase):
    def test_git_ignores_no_module_of_the_library_or_its_tests(self):
        try:
            asked = subprocess.run(
                ["git", "-c", "core.fsmonitor=false", "ls-files", "--others", "--ignored", "--exclude-standard", "--", "src/*.py",
                 "tests/*.py"], cwd=FOLDER, capture_output=True, text=True, check=True)
        except (OSError, subprocess.CalledProcessError):
            self.skipTest("not a checkout of the repository")
        self.assertEqual([], asked.stdout.splitlines())


if __name__ == "__main__":
    unittest.main()
