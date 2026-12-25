"""tools/security/diff-findings.py: what counts as a new finding, and where its inputs come from.

    python3 -m unittest discover -s tools/security/tests -t .

The scan tests need semgrep (uv, GPS_SEMGREP_BIN or semgrep on PATH) and are skipped
without it. Suppression markers are assembled at run time so this file carries none.
"""

import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

TOOLS = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SCRIPT = os.path.join(TOOLS, "diff-findings.py")

spec = importlib.util.spec_from_file_location("diff_findings", SCRIPT)
diff_findings = importlib.util.module_from_spec(spec)
spec.loader.exec_module(diff_findings)

NOSEM = "no" + "semgrep"
NOSEM_SHORT = "no" + "sem"
NOSEC = "no" + "sec"
ZIZMOR = "zizmor" + ": ignore"
GITLEAKS = "gitleaks" + ":allow"

RULE = textwrap.dedent("""\
    rules:
      - id: no-eval
        languages: [python]
        severity: ERROR
        message: eval runs code
        pattern: eval(...)
    """)
WEAKER_RULE = RULE.replace("pattern: eval(...)", "pattern: eval(1)")
EXTRA_RULE = textwrap.dedent("""\
    rules:
      - id: no-exec
        languages: [python]
        severity: ERROR
        message: exec runs code
        pattern: exec(...)
    """)
APP = textwrap.dedent("""\
    def run(source):
        return eval(
            "1 + "
            + source
        )
    """)


def semgrep_available():
    return bool(os.environ.get("GPS_SEMGREP_BIN") or shutil.which("uvx") or shutil.which("semgrep"))


class FingerprintTest(unittest.TestCase):
    def lines(self, text):
        return text.splitlines()

    def run_introduced(self, new, olds, versions):
        return diff_findings.introduced(new, olds, lambda version, path: self.lines(versions[version][path]))

    def test_an_edit_inside_a_multi_line_match_is_not_new(self):
        old = 'x = 1\nauthenticate(optional = true) {\n    summary = "Get conversation history"\n}\n'
        new = 'x = 1\nauthenticate(optional = true) {\n    summary = "Get one conversation history"\n}\n'
        finding = ("ktor-optional-auth-undocumented", "A.kt", 2, 4, "")
        fresh = self.run_introduced([finding], [[finding]], {None: {"A.kt": new}, 0: {"A.kt": old}})
        self.assertEqual(fresh, [])

    def test_a_moved_finding_is_not_new(self):
        old = "authenticate(optional = true) {\n}\n"
        new = "\n\n\nauthenticate(optional = true) {\n}\n"
        fresh = self.run_introduced([("r", "A.kt", 4, 5, "")], [[("r", "A.kt", 1, 2, "")]],
                                    {None: {"A.kt": new}, 0: {"A.kt": old}})
        self.assertEqual(fresh, [])

    def test_another_copy_is_new(self):
        old = "eval(a)\n"
        new = "eval(a)\neval(a)\n"
        fresh = self.run_introduced([("r", "a.py", 1, 1, ""), ("r", "a.py", 2, 2, "")], [[("r", "a.py", 1, 1, "")]],
                                    {None: {"a.py": new}, 0: {"a.py": old}})
        self.assertEqual(fresh, [("r", "a.py", 2, 2, "")])

    def test_a_changed_first_line_is_new(self):
        fresh = self.run_introduced([("r", "a.py", 1, 1, "")], [[("r", "a.py", 1, 1, "")]],
                                    {None: {"a.py": "eval(b)\n"}, 0: {"a.py": "eval(a)\n"}})
        self.assertEqual(len(fresh), 1)

    def test_whitespace_on_the_first_line_does_not_matter(self):
        fresh = self.run_introduced([("r", "a.py", 1, 1, "")], [[("r", "a.py", 1, 1, "")]],
                                    {None: {"a.py": "    eval( a )\n"}, 0: {"a.py": "eval(  a  )\n"}})
        self.assertEqual(fresh, [])
        fresh = self.run_introduced([("r", "a.py", 1, 1, "")], [[("r", "a.py", 1, 1, "")]],
                                    {None: {"a.py": "    eval(a)\n"}, 0: {"a.py": "eval(a)\n"}})
        self.assertEqual(fresh, [])

    def test_the_old_version_with_most_copies_counts(self):
        finding = [("r", "a.py", 1, 1, ""), ("r", "a.py", 2, 2, "")]
        fresh = self.run_introduced(finding, [[("r", "a.py", 1, 1, "")], finding],
                                    {None: {"a.py": "eval(a)\neval(a)\n"}, 0: {"a.py": "eval(a)\n"},
                                     1: {"a.py": "eval(a)\neval(a)\n"}})
        self.assertEqual(fresh, [])

    def test_rule_sets_share_one_rule_key(self):
        self.assertEqual(diff_findings.rule_key("rules-0..semgrep.kotlin.cors-anyhost"),
                         diff_findings.rule_key("rules-1..semgrep.kotlin.cors-anyhost"))


class SuppressionTest(unittest.TestCase):
    def test_a_suppression_needs_a_reason_and_a_linear_id(self):
        self.assertFalse(diff_findings.justified(f"x = 1  # {NOSEC}"))
        self.assertFalse(diff_findings.justified(f"get(x) {{ // {NOSEM}"))
        self.assertFalse(diff_findings.justified(f"get(x) {{ // {NOSEM_SHORT}"))
        self.assertFalse(diff_findings.justified(f"// {NOSEM}: cors-anyhost -- reviewed"))
        self.assertFalse(diff_findings.justified(f"// {NOSEM}: cors-anyhost (UA-123)"))
        self.assertFalse(diff_findings.justified(f"// {NOSEM}: cors-anyhost -- (UA-123)"))
        self.assertFalse(diff_findings.justified(f"// {NOSEM}: cors-anyhost -- see CWE-942"))
        self.assertTrue(diff_findings.justified(f"// {NOSEM}: cors-anyhost -- local dev only (UA-123)"))
        self.assertTrue(diff_findings.justified(f"x = 1  # {NOSEC} B105 -- fixture key, not a secret (UA-9)"))

    def test_every_marker_is_recognised(self):
        for marker in (f"# {NOSEM}", f"// {NOSEM_SHORT}", f"/* {NOSEM} */", f"# {NOSEC}", f"# {ZIZMOR}[x]",
                       f"# {GITLEAKS}", f"<!-- {NOSEM} -->"):
            self.assertTrue(diff_findings.SUPPRESSION.search(f"code {marker}"), marker)
        self.assertFalse(diff_findings.SUPPRESSION.search("nosemantic = 1  # nosemantic"))

    def test_added_lines_are_numbered_in_the_new_file(self):
        diff = textwrap.dedent("""\
            diff --git a/a.py b/a.py
            --- a/a.py
            +++ b/a.py
            @@ -2,0 +3,2 @@
            +x = 1
            +y = 2
            """)
        self.assertEqual(diff_findings.parse_added_lines(diff), {"a.py": [(3, "x = 1"), (4, "y = 2")]})


class Repo:
    """A throwaway git repository; commits go through plumbing, so no hook runs."""

    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="gps-diff-findings-test-")
        self.env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.com",
                        GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com",
                        GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        self.env.pop("GITHUB_ACTIONS", None)
        self.git("init", "-q", "-b", "main")

    def git(self, *args):
        return subprocess.run(["git", "-c", "core.fsmonitor=false", *args], cwd=self.root, env=self.env,
                              check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.decode().strip()

    def write(self, path, text):
        target = os.path.join(self.root, path)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w") as handle:
            handle.write(text)

    def stage(self, path, text):
        self.write(path, text)
        self.git("add", "--", path)

    def commit(self, message="c"):
        tree = self.git("write-tree")
        parents = []
        if subprocess.run(["git", "rev-parse", "-q", "--verify", "HEAD"], cwd=self.root, env=self.env,
                          stdout=subprocess.DEVNULL).returncode == 0:
            parents = ["-p", "HEAD"]
        commit = self.git("commit-tree", tree, *parents, "-m", message)
        self.git("update-ref", "HEAD", commit)
        return commit

    def check(self, *args):
        proc = subprocess.run([sys.executable, SCRIPT, *args], cwd=self.root, env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return proc.returncode, proc.stdout.decode() + proc.stderr.decode()

    def close(self):
        shutil.rmtree(self.root, ignore_errors=True)


@unittest.skipUnless(semgrep_available(), "semgrep is not available (install uv)")
class GuardrailsArrivalTest(unittest.TestCase):
    """The change that brings the rules in scans against a base with no .semgrepignore."""

    def setUp(self):
        self.repo = Repo()
        self.repo.stage("app/run.py", "x = 1\n")
        self.base = self.repo.commit("before the guardrails")
        self.repo.stage(".semgrep/rules.yaml", RULE)
        self.repo.stage(".semgrep/fixture.py", "eval(input())\n")
        self.repo.stage(".semgrepignore", ".semgrep/\ntests/\n")
        self.repo.stage("tests/test_run.py", "eval(input())\n")

    def tearDown(self):
        self.repo.close()

    def scan(self):
        return self.repo.check("semgrep", "--base", self.base, "--required", "--config", ".semgrep")

    def test_its_own_fixtures_and_tests_are_skipped(self):
        self.repo.commit("guardrails")
        status, output = self.scan()
        self.assertEqual(status, 0, output)

    def test_shipped_code_it_adds_is_still_scanned(self):
        self.repo.stage("app/new.py", "eval(input())\n")
        self.repo.commit("guardrails and code")
        status, output = self.scan()
        self.assertEqual(status, 1, output)
        self.assertIn("app/new.py:1", output)

    def test_once_the_base_has_the_file_a_change_cannot_exempt_itself(self):
        self.repo.commit("guardrails")
        base = self.repo.git("rev-parse", "HEAD")
        self.repo.stage(".semgrepignore", ".semgrep/\ntests/\napp/\n")
        self.repo.stage("app/new.py", "eval(input())\n")
        self.repo.commit("exempt app/")
        status, output = self.repo.check("semgrep", "--base", base, "--required", "--config", ".semgrep")
        self.assertEqual(status, 1, output)
        self.assertIn("app/new.py:1", output)


@unittest.skipUnless(semgrep_available(), "semgrep is not available (install uv)")
class StagedScanTest(unittest.TestCase):
    def setUp(self):
        self.repo = Repo()
        self.repo.stage(".semgrep/rules.yaml", RULE)
        self.repo.stage(".semgrepignore", ".semgrep/\n")
        self.repo.stage("app/run.py", APP)
        self.repo.commit()

    def tearDown(self):
        self.repo.close()

    def scan(self):
        return self.repo.check("semgrep", "--staged", "--required", "--config", ".semgrep")

    def test_edits_inside_a_finding_pass_and_a_new_instance_blocks(self):
        self.repo.stage("app/run.py", APP.replace('"1 + "', '"2 + "'))
        status, output = self.scan()
        self.assertEqual(status, 0, output)
        self.repo.stage("app/run.py", APP + "\n\ndef again(source):\n    return eval(source)\n")
        status, output = self.scan()
        self.assertEqual(status, 1, output)
        self.assertIn("app/run.py:9", output)

    def test_working_tree_rules_and_files_are_never_read(self):
        self.repo.stage("app/run.py", APP.replace('"1 + "', '"2 + "'))
        self.repo.write(".semgrep/half.yaml", "rules:\n  - id: half\n    languages: [python\n")
        self.repo.write("app/run.py", APP + "\neval(1)\n")
        status, output = self.scan()
        self.assertEqual(status, 0, output)

    def test_a_staged_ignore_line_does_not_exempt_its_own_commit(self):
        self.repo.stage(".semgrepignore", ".semgrep/\napp/\n")
        self.repo.stage("app/new.py", "eval(input())\n")
        status, output = self.scan()
        self.assertEqual(status, 1, output)
        self.assertIn("app/new.py:1", output)

    def test_a_weakened_rule_does_not_hide_a_finding_in_its_own_commit(self):
        self.repo.stage(".semgrep/rules.yaml", WEAKER_RULE)
        self.repo.stage("app/new.py", "eval(input())\n")
        status, output = self.scan()
        self.assertEqual(status, 1, output)

    def test_a_new_rule_adds_findings(self):
        self.repo.stage(".semgrep/extra.yaml", EXTRA_RULE)
        self.repo.stage("app/new.py", "exec(input())\n")
        status, output = self.scan()
        self.assertEqual(status, 1, output)
        self.assertIn("no-exec", output)

    def test_a_broken_staged_rule_blocks(self):
        self.repo.stage(".semgrep/half.yaml", "rules:\n  - id: half\n    languages: [python\n")
        self.repo.stage("app/new.py", "x = 1\n")
        status, output = self.scan()
        self.assertEqual(status, 2, output)


class BaseAndSuppressionTest(unittest.TestCase):
    def setUp(self):
        self.repo = Repo()
        self.repo.stage("app/a.py", "x = 1\n")
        self.base = self.repo.commit()

    def tearDown(self):
        self.repo.close()

    def test_suppressions_warn_when_staged_and_block_with_strict(self):
        self.repo.stage("app/a.py", f"x = 1\ny = eval(z)  # {NOSEC}\n")
        status, output = self.repo.check("suppressions", "--staged")
        self.assertEqual(status, 0, output)
        self.assertIn("warning: app/a.py:2", output)
        self.repo.commit()
        status, output = self.repo.check("suppressions", "--base", self.base, "--strict")
        self.assertEqual(status, 1, output)

    def test_a_justified_suppression_passes_strict(self):
        self.repo.stage("app/a.py", f"x = 1\ny = eval(z)  # {NOSEC} B307 -- constant input (UA-1)\n")
        self.repo.commit()
        status, output = self.repo.check("suppressions", "--base", self.base, "--strict")
        self.assertEqual(status, 0, output)
        self.assertIn("note: app/a.py:2", output)

    def test_suppressions_in_documentation_are_ignored(self):
        self.repo.stage("docs/a.md", f"Write `# {NOSEC} -- why` next to it.\n")
        self.repo.commit()
        status, output = self.repo.check("suppressions", "--base", self.base, "--strict")
        self.assertEqual(status, 0, output)

    def test_an_unknown_base_falls_back_to_the_merge_base(self):
        self.repo.git("branch", "development")
        self.repo.stage("app/a.py", f"x = 2  # {NOSEC}\n")
        self.repo.commit()
        status, output = self.repo.check("suppressions", "--base", "0" * 40, "--fallback-base", "development",
                                         "--strict")
        self.assertEqual(status, 1, output)
        self.assertIn("merge base with development", output)

    def test_an_unknown_base_without_a_fallback_fails(self):
        self.repo.stage("app/a.py", "x = 2\n")
        self.repo.commit()
        status, output = self.repo.check("suppressions", "--base", "0" * 40, "--fallback-base", "nope")
        self.assertEqual(status, 2, output)


if __name__ == "__main__":
    unittest.main()
