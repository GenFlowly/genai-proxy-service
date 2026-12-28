""".github/scripts/actions_log_scan.py and .github/log-scan.gitleaks.toml (actions-log-scan.yml).

The script runs against fake gh and gitleaks executables: it scans only completed runs updated in
the window and never its own, skips runs whose logs are gone, reports run, workflow, log file and
rule but never the value, and deletes each leaking run's logs once. The config runs against the
real gitleaks when it is on PATH: planted credentials are caught and only the known-harmless shapes
pass. Planted values are built at run time from a fixed seed, so no key-shaped literal is in here.

    python3 -m unittest discover -s tools/security/tests -t .
"""

import datetime
import hashlib
import importlib.util
import json
import os
import random
import shutil
import string
import subprocess
import tempfile
import textwrap
import unittest
import zipfile

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
SCRIPT = os.path.join(REPO, ".github", "scripts", "actions_log_scan.py")
CONFIG = os.path.join(REPO, ".github", "log-scan.gitleaks.toml")
REAL_GITLEAKS = shutil.which("gitleaks")
REPOSITORY = "GenFlowly/genai-proxy-service"
OWN_RUN = "9000"
# What the fake gitleaks reports as Secret, Match and Line: it must never reach the output.
CANARY = "canary-value-that-must-never-be-printed"
TS = "2026-12-27T10:00:00.1234567Z "

# The fake gh logs its arguments to $FAKE/gh.log, prints $FAKE/runs for the run listing, serves
# $FAKE/zips/<id>.zip as a run's logs or fails with the status in $FAKE/status/<id> (404 when
# neither exists), and fails a delete with HTTP 500 when $FAKE/delete_fails exists.
FAKE_GH = textwrap.dedent("""\
    #!/usr/bin/env python3
    import os, re, sys
    fake = os.environ["FAKE"]
    args = sys.argv[1:]
    with open(os.path.join(fake, "gh.log"), "a") as log:
        log.write(" ".join(args) + "\\n")
    def fail(status):
        sys.stderr.write(f"gh: request failed (HTTP {status})\\n")
        sys.exit(1)
    if args[:2] == ["api", "--paginate"]:
        if os.path.exists(os.path.join(fake, "list_fails")):
            fail(502)
        sys.stdout.write(open(os.path.join(fake, "runs")).read())
        sys.exit(0)
    if args[:3] == ["api", "-X", "DELETE"]:
        if os.path.exists(os.path.join(fake, "delete_fails")):
            fail(500)
        sys.exit(0)
    run_id = re.fullmatch(r"repos/[^/]+/[^/]+/actions/runs/(\\d+)/logs", args[1]).group(1)
    archive = os.path.join(fake, "zips", run_id + ".zip")
    if os.path.exists(archive):
        sys.stdout.buffer.write(open(archive, "rb").read())
        sys.exit(0)
    status = os.path.join(fake, "status", run_id)
    fail(open(status).read().strip() if os.path.exists(status) else 404)
    """)

# The fake gitleaks records its arguments in $FAKE/gitleaks.json and reports one finding, rule
# <rule>, for every line holding "LEAK:<rule>".
FAKE_GITLEAKS = textwrap.dedent("""\
    #!/usr/bin/env python3
    import json, os, re, sys
    args = sys.argv[1:]
    json.dump(args, open(os.path.join(os.environ["FAKE"], "gitleaks.json"), "w"))
    findings = []
    for root, _, files in os.walk(args[1]):
        for name in files:
            path = os.path.join(root, name)
            for number, line in enumerate(open(path, encoding="utf-8-sig"), 1):
                for rule in re.findall(r"LEAK:([\\w-]+)", line):
                    findings.append({"File": path, "RuleID": rule, "StartLine": number,
                                     "Secret": os.environ["CANARY"], "Match": os.environ["CANARY"],
                                     "Line": os.environ["CANARY"], "Fingerprint": os.environ["CANARY"]})
    json.dump(findings, open(args[args.index("--report-path") + 1], "w"))
    """)


def _iso(hours_ago):
    moment = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=hours_ago)
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _run(run_id, hours_ago=1, status="completed", path=".github/workflows/dev-proxy-server.yml"):
    return {"id": int(run_id), "status": status, "updated_at": _iso(hours_ago), "path": path}


def _load_script():
    spec = importlib.util.spec_from_file_location("actions_log_scan", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _FakeGitHub(unittest.TestCase):
    """The fakes on PATH, the runs they list and what they saw."""

    gitleaks_on_path = True

    def setUp(self):
        self.fake = tempfile.mkdtemp(prefix="gps-log-scan-")
        self.bin = os.path.join(self.fake, "bin")
        for folder in (self.bin, os.path.join(self.fake, "zips"), os.path.join(self.fake, "status")):
            os.mkdir(folder)
        fakes = [("gh", FAKE_GH)] + ([("gitleaks", FAKE_GITLEAKS)] if self.gitleaks_on_path else [])
        for name, body in fakes:
            path = os.path.join(self.bin, name)
            with open(path, "w") as handle:
                handle.write(body)
            os.chmod(path, 0o755)
        self.runs()

    def tearDown(self):
        shutil.rmtree(self.fake, ignore_errors=True)

    def runs(self, *runs):
        with open(os.path.join(self.fake, "runs"), "w") as handle:
            handle.write("".join(json.dumps(run) + "\n" for run in runs))

    def logs(self, run_id, files):
        with zipfile.ZipFile(os.path.join(self.fake, "zips", f"{run_id}.zip"), "w") as bundle:
            for name, text in files.items():
                bundle.writestr(name, "\ufeff" + text)

    def status(self, run_id, code):
        with open(os.path.join(self.fake, "status", str(run_id)), "w") as handle:
            handle.write(str(code))

    def flag(self, name):
        open(os.path.join(self.fake, name), "w").close()

    def scan(self, **env):
        environment = {
            "PATH": f"{self.bin}:{os.environ['PATH']}", "FAKE": self.fake, "CANARY": CANARY,
            "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_RUN_ID": OWN_RUN, "RUNNER_TEMP": self.fake, **env,
        }
        result = subprocess.run(["python3", SCRIPT], env=environment, capture_output=True, text=True)
        self.assertNotIn(CANARY, result.stdout + result.stderr)
        self.assertNotIn("REDACTED", result.stdout + result.stderr)
        return result

    def gh_calls(self):
        try:
            with open(os.path.join(self.fake, "gh.log")) as handle:
                return handle.read().splitlines()
        except FileNotFoundError:
            return []

    def downloaded(self):
        return [call.split("/")[-2] for call in self.gh_calls()
                if call.startswith("api repos/") and call.endswith("/logs")]

    def deleted(self):
        return [call.split("/")[-2] for call in self.gh_calls() if call.startswith("api -X DELETE ")]


class ActionsLogScanTest(_FakeGitHub):
    def test_only_completed_runs_updated_in_the_window_are_scanned_never_its_own(self):
        self.runs(_run(101, hours_ago=1), _run(102, hours_ago=30), _run(103, status="in_progress"),
                  _run(OWN_RUN), _run(105, hours_ago=25.5), _run(101, hours_ago=1))
        for run_id in (101, 102, 103, OWN_RUN, 105):
            self.logs(run_id, {"0_Build.txt": TS + "ok\n"})
        for hours, expected in ((None, ["101", "105"]), ("48", ["101", "102", "105"]), ("2", ["101"])):
            with self.subTest(window=hours):
                if os.path.exists(os.path.join(self.fake, "gh.log")):
                    os.remove(os.path.join(self.fake, "gh.log"))
                result = self.scan(**({"WINDOW_HOURS": hours} if hours else {}))
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(self.downloaded(), expected)
                self.assertIn(f"{len(expected)} run(s) scanned, 0 with findings", result.stdout)
        listing = self.gh_calls()[0]
        self.assertTrue(listing.startswith(f"api --paginate repos/{REPOSITORY}/actions/runs?per_page=100"
                                           f"&created=%3E%3D"), listing)

    def test_a_run_whose_logs_are_gone_is_skipped_with_a_notice(self):
        self.runs(_run(201), _run(202), _run(203))
        self.status(201, 410)
        self.logs(203, {"0_Build.txt": TS + "ok\n"})
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("::notice::run 201 (.github/workflows/dev-proxy-server.yml): logs are gone (HTTP 410)",
                      result.stdout)
        self.assertIn("::notice::run 202 (.github/workflows/dev-proxy-server.yml): logs are gone (HTTP 404)",
                      result.stdout)
        self.assertIn("1 run(s) scanned, 0 with findings, 2 with logs gone", result.stdout)

    def test_a_finding_names_run_workflow_log_file_and_rule_never_the_value(self):
        self.runs(_run(301, path=".github/workflows/prod-proxy-server.yml"), _run(302))
        self.logs(301, {"0_Beta.txt": TS + "ok\n" + TS + "LEAK:aws-access-token\n",
                        "Beta/21_Deploy FlyioIamStack.txt": TS + "LEAK:aws-access-token LEAK:generic-api-key\n"})
        self.logs(302, {"0_Build.txt": TS + "ok\n"})
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        errors = [line for line in result.stdout.splitlines() if line.startswith("::error::")]
        self.assertEqual(errors, [
            "::error::run 301 (.github/workflows/prod-proxy-server.yml), 0_Beta.txt: aws-access-token",
            "::error::run 301 (.github/workflows/prod-proxy-server.yml), Beta/21_Deploy FlyioIamStack.txt: "
            "aws-access-token",
            "::error::run 301 (.github/workflows/prod-proxy-server.yml), Beta/21_Deploy FlyioIamStack.txt: "
            "generic-api-key",
        ])
        self.assertIn("2 run(s) scanned, 1 with findings", result.stdout)
        with open(os.path.join(self.fake, "gitleaks.json")) as handle:
            args = json.load(handle)
        self.assertEqual(args[0], "dir")
        for flag in ("--redact", "--no-banner", "--ignore-gitleaks-allow"):
            self.assertIn(flag, args)
        for flag, value in (("--config", CONFIG), ("--report-format", "json"), ("--exit-code", "0")):
            self.assertEqual(os.path.realpath(args[args.index(flag) + 1]), os.path.realpath(value))
        self.assertFalse([name for name in os.listdir(self.fake) if name.startswith("log-scan-")],
                         "the downloaded logs are removed")

    def test_a_log_file_name_cannot_start_a_workflow_command(self):
        self.runs(_run(311))
        self.logs(311, {"Build/1_x\n::warning::injected%.txt": TS + "LEAK:github-pat\n"})
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertNotIn("\n::warning::", result.stdout)
        self.assertIn("Build/1_x%0A::warning::injected%25.txt: github-pat", result.stdout)

    def test_the_logs_of_each_run_with_findings_are_deleted_once(self):
        self.runs(_run(401), _run(402), _run(403))
        self.logs(401, {"0_A.txt": TS + "LEAK:github-pat\n" + TS + "LEAK:github-pat\n",
                        "A/1_Step.txt": TS + "LEAK:private-key\n"})
        self.logs(402, {"0_B.txt": TS + "LEAK:url-with-password\n"})
        self.logs(403, {"0_C.txt": TS + "ok\n"})
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(self.deleted(), ["401", "402"])
        self.assertIn(f"api -X DELETE repos/{REPOSITORY}/actions/runs/401/logs", self.gh_calls())
        self.assertIn("run 401: logs deleted", result.stdout)

    def test_delete_logs_false_keeps_every_log(self):
        self.runs(_run(501))
        self.logs(501, {"0_A.txt": TS + "LEAK:github-pat\n"})
        result = self.scan(DELETE_LOGS="false")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(self.deleted(), [])
        self.assertIn("run 501: logs kept (DELETE_LOGS=false)", result.stdout)

    def test_a_failed_delete_is_an_error(self):
        self.runs(_run(511))
        self.logs(511, {"0_A.txt": TS + "LEAK:github-pat\n"})
        self.flag("delete_fails")
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("::error::run 511: deleting its logs failed (HTTP 500)", result.stdout)

    def test_exit_codes(self):
        self.runs(_run(601))
        self.logs(601, {"0_A.txt": TS + "ok\n"})
        cases = (
            ("clean", {}, None, 0),
            ("nothing in the window", {"WINDOW_HOURS": "0.1"}, None, 0),
            ("a finding", {}, "finding", 1),
            ("logs that cannot be downloaded", {}, "status", 2),
            ("the listing fails", {}, "list_fails", 2),
            ("a window that is not a number", {"WINDOW_HOURS": "a day"}, None, 2),
            ("a window of zero", {"WINDOW_HOURS": "0"}, None, 2),
            ("a window of nan", {"WINDOW_HOURS": "nan"}, None, 2),
            ("a window past the listing", {"WINDOW_HOURS": "10000"}, None, 2),
            ("no repository", {"GITHUB_REPOSITORY": ""}, None, 2),
        )
        for name, env, setup, code in cases:
            with self.subTest(name):
                self.runs(_run(601, hours_ago=1 if name != "nothing in the window" else 3))
                self.logs(601, {"0_A.txt": TS + ("LEAK:github-pat\n" if setup == "finding" else "ok\n")})
                for path in (os.path.join(self.fake, "list_fails"), os.path.join(self.fake, "status", "601")):
                    if os.path.exists(path):
                        os.remove(path)
                if setup == "status":
                    os.remove(os.path.join(self.fake, "zips", "601.zip"))
                    self.status(601, 502)
                elif setup == "list_fails":
                    self.flag("list_fails")
                result = self.scan(**env)
                self.assertEqual(result.returncode, code, result.stdout + result.stderr)
                if code == 2 and setup == "status":
                    self.assertIn("::error::run 601 (.github/workflows/dev-proxy-server.yml): its logs could "
                                  "not be downloaded (HTTP 502)", result.stdout)


def _seeded(seed):
    generator = random.Random(seed)
    return lambda alphabet, length: "".join(generator.choice(alphabet) for _ in range(length))


ALNUM = string.ascii_letters + string.digits
BASE64 = ALNUM + "+/"
KEY_ID_CHARS = string.ascii_uppercase + "234567"


def _planted():
    """Log files that each hold a credential, and the rules that must report it."""
    pick = _seeded(20261227)
    key_id = "AKIA" + pick(KEY_ID_CHARS, 16)
    secret = pick(BASE64, 40)
    begin, end = "-----BEGIN " + "PRIVATE KEY-----", "-----END " + "PRIVATE KEY-----"
    body = [TS + pick(BASE64, 64) for _ in range(8)]
    stack = "gen-ai-proxy-service-FlyioIamStack"
    return {
        "aws key pair": ([TS + "aws_access_key_id = " + key_id, TS + "aws_secret_access_key = " + secret],
                         {"aws-access-token", "generic-api-key"}),
        "github token": ([TS + "token: " + "ghp_" + pick(ALNUM, 36)], {"github-pat"}),
        "fly token": ([TS + "FLY_API_TOKEN=" + "FlyV1 " + "fm2_" + pick(BASE64, 300)], {"flyio-access-token"}),
        "postgres url": ([TS + "DATABASE_URL=" + "postgres" + "://app_user:" + pick(ALNUM, 24)
                          + "@db.internal.example.com:5432/app"], {"url-with-password"}),
        "private key": ([TS + begin] + body + [TS + end], {"private-key", "private-key-header"}),
        "private key without its end line": ([TS + begin] + body, {"private-key-header"}),
        "secret key output": ([TS + stack + ".ProxyAwsSecretAccessKey = " + secret], {"generic-api-key"}),
        "key id output with more on the line": (
            [TS + stack + ".ProxyAwsAccessKeyId = " + key_id + " secret=" + secret], {"aws-access-token"}),
        "key id output of another stack": ([TS + "OtherStack.ProxyAwsAccessKeyId = " + key_id],
                                           {"aws-access-token"}),
        "another sk-proj key": ([TS + "Incorrect API key provided: " + "sk-proj-" + pick(ALNUM, 48)],
                                {"generic-api-key"}),
        "a bare hash as a key": ([TS + "  key: " + hashlib.sha256(pick(ALNUM, 20).encode()).hexdigest()],
                                 {"generic-api-key"}),
        "an inline gitleaks:allow": ([TS + "token " + "ghp_" + pick(ALNUM, 36) + " # gitleaks" + ":allow"],
                                     {"github-pat"}),
    }


def _harmless():
    """Log files with the shapes the config allows, and whether the default rules flag them."""
    pick = _seeded(20261228)
    stack = "gen-ai-proxy-service-FlyioIamStack"
    cache_key = "spm-" + hashlib.sha256(pick(ALNUM, 20).encode()).hexdigest()
    fake_40 = "sk-proj-" + "Z9y8X7w6V5u4T3s2R1q0" * 2
    fake_60 = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0" * 3
    fake_test = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"
    return {
        "key id outputs": ([TS + "Outputs:", TS + stack + ".ProxyAwsAccessKeyId = AKIA" + pick(KEY_ID_CHARS, 16),
                            TS + stack + ".RetrievalAwsAccessKeyId = AKIA" + pick(KEY_ID_CHARS, 16)], True),
        "key id output as a file's first line": (
            [TS + stack + ".ProxyAwsAccessKeyId = AKIA" + pick(KEY_ID_CHARS, 16)], True),
        "cache key input": ([TS + "  path: IOS App/build", TS + "  key: " + cache_key], True),
        "cache restored": ([TS + "Cache restored from key: " + cache_key], True),
        "cache not found": ([TS + "Cache not found for input keys: " + cache_key], True),
        "cache saved": ([TS + "Cache saved with key: " + cache_key], True),
        "engine fake key, 40": ([TS + "RuntimeError: Incorrect API key provided: " + fake_40
                                 + " for patient Jane Doe"], True),
        "engine fake key, 60": ([TS + "test_x (tests.test_safe_detail.T.test_x) ... OpenAI Realtime error event: "
                                 "Incorrect API key provided: " + fake_60], True),
        "engine fake key, 60, in a sentence": ([TS + "Error code: 401 - Incorrect API key provided: " + fake_60
                                                + ". Request: https://api.example.com/v1/x"], True),
        "engine KEY constant": ([TS + "RuntimeError: Incorrect API key provided: " + fake_test], False),
        "notary key path": ([TS + "  APPLE_API_KEY: /Users/runner/work/_temp/notary.p8"], False),
        "masked or variable database password": (
            [TS + "DATABASE_URL=" + "postgres" + "://app:***@db.example.com:5432/app",
             TS + 'psql "' + "postgresql" + '://app:$PGPASSWORD@db.example.com/app"'], False),
    }


@unittest.skipIf(REAL_GITLEAKS is None, "gitleaks is not on PATH")
class LogScanConfigTest(unittest.TestCase):
    """The config with the real gitleaks, called the way the script calls it."""

    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp(prefix="gps-log-scan-config-"))
        self.script = _load_script()

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def found(self, files, config=None):
        """{case: rules found}; every case is a log file of its own."""
        logs = os.path.join(self.root, "logs")
        shutil.rmtree(logs, ignore_errors=True)
        names = {}
        for number, (case, lines) in enumerate(files.items()):
            names[f"{number}_step.txt"] = case
            os.makedirs(logs, exist_ok=True)
            with open(os.path.join(logs, f"{number}_step.txt"), "w", encoding="utf-8") as handle:
                handle.write("\ufeff" + "\n".join(lines) + "\n")
        report = os.path.join(self.root, "report.json")
        if config is None:
            result = self.script.gitleaks(logs, report)
        else:
            original, self.script.CONFIG = self.script.CONFIG, config
            try:
                result = self.script.gitleaks(logs, report)
            finally:
                self.script.CONFIG = original
        self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace")[-2000:])
        with open(report) as handle:
            findings = json.load(handle) or []
        rules = {case: set() for case in files}
        for finding in findings:
            rules[names[os.path.basename(finding["File"])]].add(finding["RuleID"])
        return rules

    def test_planted_credentials_are_caught(self):
        planted = _planted()
        found = self.found({case: lines for case, (lines, _) in planted.items()})
        for case, (_, expected) in planted.items():
            with self.subTest(case):
                self.assertTrue(expected <= found[case], f"{case}: found {sorted(found[case])}")

    def test_only_the_known_harmless_shapes_pass(self):
        harmless = _harmless()
        files = {case: lines for case, (lines, _) in harmless.items()}
        found = self.found(files)
        for case in harmless:
            with self.subTest(case):
                self.assertEqual(found[case], set(), f"{case}: found {sorted(found[case])}")
        default = os.path.join(self.root, "default.toml")
        with open(default, "w") as handle:
            handle.write("[extend]\nuseDefault = true\n")
        flagged = self.found(files, config=default)
        for case, (_, flagged_by_default) in harmless.items():
            if flagged_by_default:
                with self.subTest(f"{case}, without the allowlists"):
                    self.assertTrue(flagged[case], f"{case} passes the default rules: its allowlist is untested")


@unittest.skipIf(REAL_GITLEAKS is None, "gitleaks is not on PATH")
class ActionsLogScanEndToEndTest(_FakeGitHub):
    """The script with the fake gh and the real gitleaks."""

    gitleaks_on_path = False

    def test_a_leaking_run_fails_and_loses_its_logs_and_a_harmless_one_passes(self):
        planted, harmless = _planted(), _harmless()
        self.runs(_run(701, path=".github/workflows/prod-ios-app-store.yml"), _run(702))
        self.logs(701, {"Beta/3_Deploy.txt": "\n".join(planted["github token"][0]) + "\n"})
        self.logs(702, {f"Build/{n}_Step {n}.txt": "\n".join(lines) + "\n"
                        for n, (lines, _) in enumerate(harmless.values())})
        result = self.scan()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual([line for line in result.stdout.splitlines() if line.startswith("::error::")],
                         ["::error::run 701 (.github/workflows/prod-ios-app-store.yml), Beta/3_Deploy.txt: github-pat"])
        self.assertEqual(self.deleted(), ["701"])
        self.assertIn("2 run(s) scanned, 1 with findings", result.stdout)


if __name__ == "__main__":
    unittest.main()
