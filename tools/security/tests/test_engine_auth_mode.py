""".github/scripts/engine_auth_mode.sh, the deploy workflows' engine auth mode (UA-679), with curl and
flyctl replaced by fakes: an engine never enforces ahead of a proxy that doesn't sign, comes back to
enforce once the new proxy signs, and a configured report mode needs a near end date.

    python3 -m unittest discover -s tools/security/tests -t .
"""

import datetime
import os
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


class EngineAuthModeTest(unittest.TestCase):
    def setUp(self):
        self.fake = tempfile.mkdtemp(prefix="gps-engine-auth-")
        self.bin = os.path.join(self.fake, "bin")
        os.mkdir(self.bin)
        for name, body in (("curl", FAKE_CURL), ("flyctl", FAKE_FLYCTL)):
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

    def test_a_live_proxy_that_does_not_sign_puts_the_engine_in_report_mode(self):
        for states in (("unsigned",), ("down",)):
            with self.subTest(states=states):
                open(self.output, "w").close()
                self.health(*states)
                result = self.run_script("choose", CONFIGURED="enforce")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.outputs(), {"configured": "enforce", "mode": "report", "proxy_signs": "false"})
                self.assertIn("::warning::", result.stdout)

    def test_a_live_proxy_that_signs_keeps_the_configured_mode(self):
        self.health("down", "signs")
        result = self.run_script("choose", CONFIGURED="enforce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.outputs(), {"configured": "enforce", "mode": "enforce", "proxy_signs": "true"})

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
                    self.assertEqual(self.outputs()["mode"], "report")
                else:
                    self.assertIn("ENGINE_SERVICE_AUTH_REPORT_UNTIL", result.stderr)

    def test_an_unknown_mode_is_refused(self):
        self.health("signs")
        result = self.run_script("choose", CONFIGURED="off")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("enforce or report", result.stderr)

    def test_restore_sets_enforce_once_the_new_proxy_signs_and_waits_for_the_engine(self):
        self.health("unsigned", "signs")
        self.checks_after(1)
        result = self.run_script("restore", CONFIGURED="enforce", MODE="report")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        log = self.flyctl_log()
        self.assertIn("flyctl secrets import --app genai-retrieval-server-development\n  stdin: ENGINE_SERVICE_AUTH=enforce", log)
        self.assertNotIn("--stage", log)
        self.assertIn("flyctl machine start --app genai-retrieval-server-development m2", log)
        self.assertIn("passing", result.stdout)

    def test_restore_leaves_report_and_fails_when_the_proxy_never_signs(self):
        self.health("unsigned")
        result = self.run_script("restore", CONFIGURED="enforce", MODE="report")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("left in report mode", result.stderr)
        self.assertNotIn("secrets import", self.flyctl_log())

    def test_restore_fails_when_the_engine_does_not_come_back_healthy(self):
        self.health("signs")
        self.checks_after(99)
        result = self.run_script("restore", CONFIGURED="enforce", MODE="report")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not reach passing health checks", result.stderr)

    def test_restore_does_nothing_when_the_deploy_ran_the_configured_mode(self):
        self.health("unsigned")
        result = self.run_script("restore", CONFIGURED="enforce", MODE="enforce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.flyctl_log(), "")


if __name__ == "__main__":
    unittest.main()
