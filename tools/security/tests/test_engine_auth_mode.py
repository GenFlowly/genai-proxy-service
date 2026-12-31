""".github/scripts/engine_auth_mode.sh and the deploy workflows' "Set the Fly apps' AWS keys and service
key" step (UA-679), with curl, flyctl and aws replaced by fakes: an engine never enforces ahead of a
proxy that doesn't sign and ends report mode by a deadline, comes back to enforce once the new proxy
signs, a configured report mode needs a near end date, and a key replaced within 7 days stays valid
on the engine alone, for verifying, until the new proxy is live.

    python3 -m unittest discover -s tools/security/tests -t .
"""

import datetime
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import textwrap
import unittest

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
SCRIPT = os.path.join(REPO, ".github", "scripts", "engine_auth_mode.sh")

# The fake curl answers each call with the next line of $FAKE/health (signs, unsigned or down;
# the last line repeats); the fake flyctl logs its arguments and stdin and reports machines
# whose checks pass after $FAKE/checks_after listings.
FAKE_CURL = textwrap.dedent("""\
    #!/usr/bin/env bash
    n=$(cat "$FAKE/curl_calls" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE/curl_calls"
    state=$(sed -n "${n}p" "$FAKE/health"); [ -n "$state" ] || state=$(tail -n 1 "$FAKE/health")
    case "$state" in
      down) exit 7 ;;
      signs) printf 'HTTP/2 200\\r\\ncontent-type: application/json\\r\\nx-engine-calls-signed: v1\\r\\n\\r\\n' ;;
      unsigned) printf 'HTTP/2 200\\r\\ncontent-type: application/json\\r\\n\\r\\n' ;;
    esac
    """)
FAKE_FLYCTL = textwrap.dedent("""\
    #!/usr/bin/env bash
    echo "flyctl $*" >> "$FAKE/flyctl.log"
    if [ "$1 $2" = "secrets import" ]; then sed 's/^/  stdin: /' >> "$FAKE/flyctl.log"; exit 0; fi
    if [ "$1 $2" = "machines list" ]; then
      n=$(cat "$FAKE/lists" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE/lists"
      if [ "$n" -gt "$(cat "$FAKE/checks_after")" ]; then status=passing; else status=critical; fi
      printf '[{"id":"m1","state":"started","checks":[{"status":"%s"}]},{"id":"m2","state":"stopped","checks":[]}]' "$status"
      exit 0
    fi
    exit 0
    """)


# The fake aws answers each parameter from $FAKE/<its name after the stage>, and the engine key's
# history from that file, $FAKE/created and, when it exists, the version before it, $FAKE/previous.
FAKE_AWS = textwrap.dedent("""\
    #!/usr/bin/env bash
    args="$*"
    [[ "$1" != ssm || "$args" == *--with-decryption* ]] || { echo "not decrypted" >&2; exit 1; }
    name=$(printf '%s' "$args" | sed -n 's/.*--name gen-ai-proxy-service-development-\\([a-z-]*\\) .*/\\1/p')
    case "$1 $2" in
      "ssm get-parameter") cat "$FAKE/$name" ;;
      "ssm get-parameter-history")
        previous=$(cat "$FAKE/previous" 2>/dev/null || true)
        jq -n --arg now "$(cat "$FAKE/$name")" --arg since "$(cat "$FAKE/created")" --arg previous "$previous" \\
          '{Parameters: ([{Version: 2, Value: $now, LastModifiedDate: $since}]
            + if $previous == "" then [] else [{Version: 1, Value: $previous, LastModifiedDate: "2020-01-01T00:00:00+00:00"}] end)}' ;;
      "sts get-caller-identity") echo 000000000000 ;;
      *) exit 1 ;;
    esac
    """)


def _write(path, text):
    with open(path, "w") as f:
        f.write(text)


class _Fakes(unittest.TestCase):
    """The fakes on PATH, and what they saw."""

    def setUp(self):
        self.fake = tempfile.mkdtemp(prefix="gps-engine-auth-")
        self.bin = os.path.join(self.fake, "bin")
        os.mkdir(self.bin)
        for name, body in (("curl", FAKE_CURL), ("flyctl", FAKE_FLYCTL), ("aws", FAKE_AWS)):
            path = os.path.join(self.bin, name)
            with open(path, "w") as f:
                f.write(body)
            os.chmod(path, 0o755)
        self.output = os.path.join(self.fake, "github_output")
        self.checks_after(0)

    def tearDown(self):
        shutil.rmtree(self.fake, ignore_errors=True)

    def health(self, *states):
        with open(os.path.join(self.fake, "health"), "w") as f:
            f.write("\n".join(states) + "\n")

    def checks_after(self, listings):
        with open(os.path.join(self.fake, "checks_after"), "w") as f:
            f.write(str(listings))

    def run_script(self, command, **env):
        environment = {
            "PATH": f"{self.bin}:{os.environ['PATH']}", "FAKE": self.fake, "GITHUB_OUTPUT": self.output,
            "SLEEP_SEC": "0", "CHECK_ATTEMPTS": "3", "WAIT_ATTEMPTS": "4",
            "PROXY_HEALTH_URL": "https://genai-proxy-server-development.fly.dev/health",
            "ENGINE_APP": "genai-retrieval-server-development", **env,
        }
        return subprocess.run(["bash", SCRIPT, command], env=environment, capture_output=True, text=True)

    def outputs(self):
        with open(self.output) as f:
            return dict(line.strip().split("=", 1) for line in f if "=" in line)

    def flyctl_log(self):
        try:
            with open(os.path.join(self.fake, "flyctl.log")) as f:
                return f.read()
        except FileNotFoundError:
            return ""


class EngineAuthModeTest(_Fakes):
    def test_a_live_proxy_that_does_not_sign_puts_the_engine_in_report_mode_for_two_hours_at_most(self):
        for states in (("unsigned",), ("down",)):
            with self.subTest(states=states):
                open(self.output, "w").close()
                self.health(*states)
                before = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
                result = self.run_script("choose", CONFIGURED="enforce")
                self.assertEqual(result.returncode, 0, result.stderr)
                outputs = self.outputs()
                until = datetime.datetime.strptime(outputs.pop("report_until"), "%Y-%m-%dT%H:%M:%SZ").replace(
                    tzinfo=datetime.timezone.utc)
                self.assertEqual(outputs, {"configured": "enforce", "mode": "report", "proxy_signs": "false"})
                self.assertLessEqual(abs((until - before).total_seconds() - 7200), 60)
                self.assertIn("::warning::", result.stdout)

    def test_a_live_proxy_that_signs_keeps_the_configured_mode(self):
        self.health("down", "signs")
        result = self.run_script("choose", CONFIGURED="enforce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.outputs(), {"configured": "enforce", "mode": "enforce", "report_until": "",
                                          "proxy_signs": "true"})

    def test_a_configured_report_needs_an_end_date_at_most_seven_days_ahead(self):
        self.health("signs")
        today = datetime.datetime.now(datetime.timezone.utc).date()
        for until, ok in (("", False), ("soon", False), (today.isoformat(), False),
                          ((today + datetime.timedelta(days=8)).isoformat(), False),
                          ((today + datetime.timedelta(days=7)).isoformat(), True),
                          ((today + datetime.timedelta(days=1)).isoformat(), True)):
            with self.subTest(until=until):
                open(self.output, "w").close()
                result = self.run_script("choose", CONFIGURED="report", REPORT_UNTIL=until)
                self.assertEqual(result.returncode == 0, ok, result.stdout + result.stderr)
                if ok:
                    self.assertEqual((self.outputs()["mode"], self.outputs()["report_until"]), ("report", until))
                else:
                    self.assertIn("ENGINE_SERVICE_AUTH_REPORT_UNTIL", result.stderr)

    def test_an_unknown_mode_is_refused(self):
        self.health("signs")
        result = self.run_script("choose", CONFIGURED="off")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("enforce or report", result.stderr)

    def test_grace_gives_the_replaced_key_two_hours_when_the_stored_key_is_under_seven_days_old(self):
        now = datetime.datetime.now(datetime.timezone.utc)
        for since, kept in ((now - datetime.timedelta(hours=1)).isoformat(), True), \
                           ((now - datetime.timedelta(days=6)).strftime("%Y-%m-%dT%H:%M:%S.%f+00:00"), True), \
                           (str((now - datetime.timedelta(minutes=5)).timestamp()), True), \
                           ((now - datetime.timedelta(days=8)).isoformat(), False), \
                           ("", False), ("None", False):
            with self.subTest(since=since):
                result = self.run_script("grace", KEY_SINCE=since)
                self.assertEqual(result.returncode, 0, result.stderr)
                if kept:
                    until = datetime.datetime.strptime(result.stdout.strip(), "%Y-%m-%dT%H:%M:%SZ").replace(
                        tzinfo=datetime.timezone.utc)
                    self.assertLessEqual(abs((until - now).total_seconds() - 7200), 60)
                else:
                    self.assertEqual(result.stdout, "")
        self.assertIn("::warning::", self.run_script("grace", KEY_SINCE="soon").stderr)

    def test_restore_sets_enforce_once_the_new_proxy_signs_and_waits_for_the_engine(self):
        self.health("unsigned", "signs")
        self.checks_after(1)
        result = self.run_script("restore", CONFIGURED="enforce", MODE="report", PREVIOUS_KEY="none",
                                 PROXY_DEPLOYED="success")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        log = self.flyctl_log()
        self.assertIn("flyctl secrets import --app genai-retrieval-server-development --stage\n"
                      "  stdin: ENGINE_SERVICE_AUTH=enforce\nflyctl secrets deploy --app genai-retrieval-server-development", log)
        self.assertNotIn("unset", log)
        self.assertIn("flyctl machine start --app genai-retrieval-server-development m2", log)
        self.assertIn("passing", result.stdout)

    def test_restore_removes_the_replaced_key_once_the_proxy_deploy_succeeded(self):
        self.health("signs")
        result = self.run_script("restore", CONFIGURED="enforce", MODE="enforce", PREVIOUS_KEY="set",
                                 PROXY_DEPLOYED="success")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.flyctl_log().splitlines()[:2], [
            "flyctl secrets unset --app genai-retrieval-server-development --stage ENGINE_SERVICE_KEY_PREVIOUS "
            "ENGINE_SERVICE_KEY_PREVIOUS_UNTIL",
            "flyctl secrets deploy --app genai-retrieval-server-development"])

    def test_restore_sets_the_mode_and_removes_the_replaced_key_in_one_restart(self):
        self.health("signs")
        result = self.run_script("restore", CONFIGURED="enforce", MODE="report", PREVIOUS_KEY="set",
                                 PROXY_DEPLOYED="success")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        log = self.flyctl_log()
        self.assertEqual(log.count("secrets deploy"), 1)
        self.assertLess(log.index("secrets import"), log.index("secrets unset"))
        self.assertLess(log.index("secrets unset"), log.index("secrets deploy"))

    def held_until(self, name):
        """The deadline restore staged for [name], checked to be about six days away."""
        match = re.search(rf"stdin: {name}=(\S+)", self.flyctl_log())
        self.assertIsNotNone(match, self.flyctl_log())
        until = datetime.datetime.strptime(match.group(1), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
        ahead = (until - datetime.datetime.now(datetime.timezone.utc)).total_seconds()
        self.assertLessEqual(abs(ahead - 6 * 86400), 120)
        return match.group(1)

    def test_restore_holds_the_replaced_key_and_fails_when_the_proxy_deploy_did_not_succeed(self):
        self.health("signs")
        for outcome in ("failure", "cancelled", "skipped", ""):
            with self.subTest(outcome=outcome):
                open(os.path.join(self.fake, "flyctl.log"), "w").close()
                result = self.run_script("restore", CONFIGURED="enforce", MODE="enforce", PREVIOUS_KEY="set",
                                         PROXY_DEPLOYED=outcome)
                self.assertNotEqual(result.returncode, 0)
                held = self.held_until("ENGINE_SERVICE_KEY_PREVIOUS_UNTIL")
                self.assertIn(held, result.stderr)
                self.assertNotIn("secrets unset", self.flyctl_log())
                self.assertIn("flyctl secrets deploy --app genai-retrieval-server-development", self.flyctl_log())

    def test_restore_after_a_successful_proxy_deploy_never_holds_report_mode_and_fails_when_it_does_not_sign(self):
        self.health("unsigned")
        result = self.run_script("restore", CONFIGURED="enforce", MODE="report", PROXY_DEPLOYED="success")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ENGINE_SERVICE_AUTH_REPORT_UNTIL and enforces after it", result.stderr)
        self.assertEqual(self.flyctl_log(), "")

    def test_restore_holds_report_mode_and_fails_when_the_proxy_deploy_failed_and_it_never_signs(self):
        for state, outcome in (("unsigned", "failure"), ("down", "cancelled"), ("unsigned", "")):
            with self.subTest(state=state, outcome=outcome):
                open(os.path.join(self.fake, "flyctl.log"), "w").close()
                self.health(state)
                result = self.run_script("restore", CONFIGURED="enforce", MODE="report", PROXY_DEPLOYED=outcome)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("stays in report mode", result.stderr)
                held = self.held_until("ENGINE_SERVICE_AUTH_REPORT_UNTIL")
                self.assertIn(held, result.stderr)
                self.assertNotIn("stdin: ENGINE_SERVICE_AUTH=enforce", self.flyctl_log())
                self.assertIn("flyctl secrets deploy --app genai-retrieval-server-development", self.flyctl_log())

    def test_restore_fails_when_the_engine_does_not_come_back_healthy(self):
        self.health("signs")
        self.checks_after(99)
        result = self.run_script("restore", CONFIGURED="enforce", MODE="report")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not reach passing health checks", result.stderr)

    def test_restore_does_nothing_when_the_deploy_ran_the_configured_mode_with_the_stored_key_alone(self):
        self.health("unsigned")
        result = self.run_script("restore", CONFIGURED="enforce", MODE="enforce", PREVIOUS_KEY="none")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.flyctl_log(), "")


def _steps(workflow: str) -> list:
    """The (name, line number) of each step in [workflow], in order."""
    with open(os.path.join(REPO, ".github", "workflows", workflow)) as f:
        return [(line[len("      - name: "):], n) for n, line in enumerate(f.read().splitlines())
                if line.startswith("      - name: ")]


def _step_script(workflow: str, name: str) -> str:
    """The run block of the step [name] in [workflow], dedented."""
    with open(os.path.join(REPO, ".github", "workflows", workflow)) as f:
        lines = f.read().splitlines()
    start = lines.index(f"      - name: {name}")
    run = next(i for i in range(start, len(lines)) if lines[i] == "        run: |")
    body = []
    for line in lines[run + 1:]:
        if line.strip() and not line.startswith(" " * 10):
            break
        body.append(line[10:])
    return "\n".join(body) + "\n"


class FlySecretsStepTest(_Fakes):
    """The workflows' "Set the Fly apps' AWS keys and service key" step, run with fake aws and flyctl."""

    STEP = "Set the Fly apps' AWS keys and service key"
    WORKFLOWS = ("dev-proxy-server.yml", "prod-proxy-server.yml")

    def setUp(self):
        super().setUp()
        self.engine_key = secrets.token_hex(32)
        self.replaced_key = secrets.token_hex(32)
        for name, app in (("proxy-aws-access-key", "proxy"), ("retrieval-aws-access-key", "retrieval")):
            _write(os.path.join(self.fake, name),
                   '{"accessKeyId": "AKIA%s", "secretAccessKey": "%s"}' % (app.upper(), secrets.token_hex(20)))
        _write(os.path.join(self.fake, "engine-service-key"), self.engine_key)
        self.key_age(days=30)

    def key_age(self, **age):
        created = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(**age)
        _write(os.path.join(self.fake, "created"), created.strftime("%Y-%m-%dT%H:%M:%S.%f+00:00"))

    def replaced(self):
        _write(os.path.join(self.fake, "previous"), self.replaced_key)

    def run_step(self, workflow, **env):
        script = os.path.join(self.fake, "step.sh")
        _write(script, _step_script(workflow, self.STEP))
        open(self.output, "w").close()
        open(os.path.join(self.fake, "flyctl.log"), "w").close()
        environment = {"PATH": f"{self.bin}:{os.environ['PATH']}", "FAKE": self.fake, "GITHUB_OUTPUT": self.output,
                       "STAGE": "development", "FLY_API_TOKEN": "fake", "ENGINE_SERVICE_AUTH": "enforce",
                       "ENGINE_MODE": "enforce", "REPORT_UNTIL": "", **env}
        return subprocess.run(["bash", script], env=environment, capture_output=True, text=True, cwd=REPO)

    def imports(self):
        """Each app's import, as {app: stdin lines}."""
        found, app = {}, None
        for line in self.flyctl_log().splitlines():
            if line.startswith("flyctl secrets import --app "):
                app = line.split("--app ")[1].split()[0]
                found[app] = []
            elif line.startswith("  stdin: ") and app:
                found[app].append(line[len("  stdin: "):])
        return found

    def test_a_steady_deploy_gives_both_apps_the_key_and_the_engine_its_mode_alone(self):
        for workflow in self.WORKFLOWS:
            with self.subTest(workflow=workflow):
                result = self.run_step(workflow)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                imports = self.imports()
                engine, proxy = imports["genai-retrieval-server-development"], imports["genai-proxy-server-development"]
                self.assertIn(f"ENGINE_SERVICE_KEY={self.engine_key}", engine)
                self.assertIn(f"ENGINE_SERVICE_KEY={self.engine_key}", proxy)
                self.assertEqual([line.split("=")[0] for line in engine],
                                 ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "ENGINE_SERVICE_KEY", "ENGINE_SERVICE_AUTH"])
                self.assertEqual((self.outputs()["engine_mode"], self.outputs()["previous_key"]), ("enforce", "none"))
                self.assertIn(f"::add-mask::{self.engine_key}", result.stdout)
                self.assertNotIn(self.engine_key, result.stdout.replace(f"::add-mask::{self.engine_key}", ""))

    def test_report_mode_reaches_the_engine_with_its_end(self):
        for workflow in self.WORKFLOWS:
            with self.subTest(workflow=workflow):
                result = self.run_step(workflow, ENGINE_MODE="report", REPORT_UNTIL="2026-12-25T14:00:00Z")
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                imports = self.imports()
                self.assertIn("ENGINE_SERVICE_AUTH=report", imports["genai-retrieval-server-development"])
                self.assertIn("ENGINE_SERVICE_AUTH_REPORT_UNTIL=2026-12-25T14:00:00Z",
                              imports["genai-retrieval-server-development"])
                self.assertIn("ENGINE_SERVICE_AUTH=enforce", imports["genai-proxy-server-development"])
                self.assertFalse(any("REPORT_UNTIL" in line for line in imports["genai-proxy-server-development"]))

    def test_report_mode_without_its_end_stops_before_any_flyctl_call(self):
        for workflow in self.WORKFLOWS:
            for until in ("", "soon", "2026-12-25 14:00"):
                with self.subTest(workflow=workflow, until=until):
                    result = self.run_step(workflow, ENGINE_MODE="report", REPORT_UNTIL=until)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("ENGINE_SERVICE_AUTH_REPORT_UNTIL", result.stderr)
                    self.assertEqual(self.flyctl_log(), "")

    def test_a_key_replaced_within_seven_days_keeps_the_replaced_one_on_the_engine_alone(self):
        self.key_age(hours=3)
        self.replaced()
        for workflow in self.WORKFLOWS:
            with self.subTest(workflow=workflow):
                result = self.run_step(workflow)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                engine = self.imports()["genai-retrieval-server-development"]
                self.assertIn(f"ENGINE_SERVICE_KEY_PREVIOUS={self.replaced_key}", engine)
                self.assertTrue(any(line.startswith("ENGINE_SERVICE_KEY_PREVIOUS_UNTIL=20") for line in engine))
                self.assertNotIn(self.replaced_key, "\n".join(self.imports()["genai-proxy-server-development"]))
                self.assertIn(f"::add-mask::{self.replaced_key}", result.stdout)
                self.assertEqual(self.outputs()["previous_key"], "set")

    def test_no_replaced_key_without_a_recent_rotation_or_a_previous_version(self):
        for age, replaced in (({"days": 8}, True), ({"hours": 3}, False)):
            if replaced:
                self.replaced()
            elif os.path.exists(os.path.join(self.fake, "previous")):
                os.remove(os.path.join(self.fake, "previous"))
            self.key_age(**age)
            for workflow in self.WORKFLOWS:
                with self.subTest(workflow=workflow, age=age, replaced=replaced):
                    result = self.run_step(workflow)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertFalse(any("PREVIOUS" in line for line in self.imports()["genai-retrieval-server-development"]))
                    self.assertEqual(self.outputs()["previous_key"], "none")


class RetrievalDeployStepTest(_Fakes):
    """The workflows' "Deploy Retrieval Server to Fly.io" step: the database's CA reaches the engine
    when the environment has one; and their first check, which stops a deploy whose durable runs
    would be off."""

    STEP = "Deploy Retrieval Server to Fly.io"
    URL = "postgresql://postgres.ref:pw@pooler.example.com:5432/postgres"
    PEM = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----"

    def run_step(self, workflow, **env):
        script = re.sub(r"\$\{\{ *[A-Za-z0-9_.]+ *\}\}", "x", _step_script(workflow, self.STEP))
        path = os.path.join(self.fake, "step.sh")
        _write(path, script)
        open(os.path.join(self.fake, "flyctl.log"), "w").close()
        environment = {"PATH": f"{self.bin}:{os.environ['PATH']}", "FAKE": self.fake, "FLY_API_TOKEN": "fake",
                       "SUPABASE_URL": "", "SUPABASE_CA_CERT": "", **env}
        return subprocess.run(["bash", path], env=environment, capture_output=True, text=True, cwd=REPO)

    def test_the_ca_is_staged_on_the_engine_only_when_the_environment_has_one(self):
        for workflow in ("dev-proxy-server.yml", "prod-proxy-server.yml"):
            with self.subTest(workflow=workflow):
                with_ca = self.run_step(workflow, SUPABASE_URL=self.URL + "?sslmode=verify-full", SUPABASE_CA_CERT=self.PEM)
                self.assertEqual(with_ca.returncode, 0, with_ca.stderr)
                log = self.flyctl_log()
                self.assertIn("--stage DATABASE_SSL_ROOT_CERT=-----BEGIN CERTIFICATE-----", log)
                self.assertNotIn("::warning::", with_ca.stdout)
                self.run_step(workflow, SUPABASE_URL=self.URL + "?sslmode=verify-full")
                self.assertNotIn("DATABASE_SSL_ROOT_CERT", self.flyctl_log())

    def run_check(self, workflow, **env):
        path = os.path.join(self.fake, "check.sh")
        _write(path, _step_script(workflow, "Check the database connection settings"))
        environment = {"PATH": os.environ["PATH"], "SUPABASE_URL": "", "SUPABASE_CA_CERT": "", **env}
        return subprocess.run(["bash", path], env=environment, capture_output=True, text=True, cwd=REPO)

    def test_a_deploy_without_a_verified_database_connection_stops_before_anything_is_deployed(self):
        cases = {
            "no url": ({}, "no SUPABASE_URL secret"),
            "sslmode=require": ({"SUPABASE_URL": self.URL + "?sslmode=require", "SUPABASE_CA_CERT": self.PEM},
                                "must use sslmode=verify-full"),
            "no ca": ({"SUPABASE_URL": self.URL + "?sslmode=verify-full"}, "no SUPABASE_CA_CERT secret"),
        }
        for workflow in ("dev-proxy-server.yml", "prod-proxy-server.yml"):
            steps = [name for name, _ in _steps(workflow)]
            self.assertEqual(steps[1], "Check the database connection settings", workflow)
            for name, (env, error) in cases.items():
                with self.subTest(workflow=workflow, case=name):
                    result = self.run_check(workflow, **env)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("::error::", result.stdout)
                    self.assertIn(error, result.stdout)
                    self.assertNotIn(self.URL, result.stdout + result.stderr)
            for env in ({"SUPABASE_URL": self.URL + "?sslmode=verify-full", "SUPABASE_CA_CERT": self.PEM},
                        {"SUPABASE_URL": self.URL + "?sslmode=verify-full&sslrootcert=/ca.pem"}):
                with self.subTest(workflow=workflow, ok=env):
                    result = self.run_check(workflow, **env)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(result.stdout, "")

if __name__ == "__main__":
    unittest.main()
