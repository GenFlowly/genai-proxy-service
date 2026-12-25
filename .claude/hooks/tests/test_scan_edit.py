"""scan-edit.sh: reports findings in the edited file from the index's rules for its language.

    python3 -m unittest discover -s .claude/hooks/tests

Needs semgrep (uv, GPS_SEMGREP_BIN or semgrep on PATH); skipped without it.
"""

import json
import os
import shutil
import subprocess
import tempfile
import textwrap
import unittest

HOOKS = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
REPO = os.path.abspath(os.path.join(HOOKS, "..", ".."))
SCRIPT = os.path.join(HOOKS, "scan-edit.sh")

RULE = textwrap.dedent("""\
    rules:
      - id: no-eval
        languages: [python]
        severity: ERROR
        message: eval runs code
        pattern: eval(...)
    """)


@unittest.skipUnless(os.environ.get("GPS_SEMGREP_BIN") or shutil.which("uvx") or shutil.which("semgrep"),
                     "semgrep is not available (install uv)")
class ScanEditTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="gps-scan-edit-test-")
        self.env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        self.git("init", "-q")
        shutil.copytree(os.path.join(REPO, "tools", "security"), os.path.join(self.root, "tools", "security"),
                        ignore=shutil.ignore_patterns("tests", "__pycache__"))
        self.write(".semgrep/python/rules.yaml", RULE)
        self.git("add", ".semgrep/python/rules.yaml")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def git(self, *args):
        subprocess.run(["git", "-c", "core.fsmonitor=false", *args], cwd=self.root, env=self.env, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def write(self, path, text):
        target = os.path.join(self.root, path)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w") as handle:
            handle.write(text)
        return target

    def run_hook(self, path, **env):
        payload = json.dumps({"tool_name": "Edit", "tool_input": {"file_path": path}})
        return subprocess.run(["bash", SCRIPT], input=payload, capture_output=True, text=True,
                              env=dict(self.env, **env), timeout=120)

    def test_a_finding_in_the_edited_file_is_reported(self):
        self.write(".semgrep/python/half.yaml", "rules:\n  - id: half\n    languages: [python\n")
        result = self.run_hook(self.write("app/run.py", "def run(x):\n    return eval(x)\n"))
        context = json.loads(result.stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn("app/run.py:2 [no-eval]", context)

    def test_a_clean_file_and_an_oversized_file_are_silent(self):
        self.assertEqual(self.run_hook(self.write("app/ok.py", "x = 1\n")).stdout, "")
        big = self.write("app/big.py", "eval(x)\n" + "# padding\n" * 200)
        self.assertEqual(self.run_hook(big, SCAN_EDIT_MAX_BYTES="100").stdout, "")


if __name__ == "__main__":
    unittest.main()
