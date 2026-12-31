"""Crash and error reports from the sidecar (UA-627): with the launch line's
crashReports on, a startup crash and a failed turn reach the fake Electron
host as envelopes on /host/crash-report, scrubbed of every key, the prompt and
the Mac's paths that were fed through them; off, nothing is sent."""
import json
import os
import secrets
import subprocess
import sys
import time
import unittest
from pathlib import Path

from hosts.mac import exit_codes
from hosts.mac.tests.harness import FakeHost, Script, Sidecar, cleanup, short_dir, stream_turn

ENGINE = Path(__file__).resolve().parents[3]

# Built at run time, so no key-shaped literal sits in the source (gitleaks reads the tests too).
DECOY_KEY = "-".join(["sk", "proj", secrets.token_hex(24)])
DECOY_ANTHROPIC = "-".join(["sk", "ant", "api03", secrets.token_urlsafe(32)])
DECOY_PROMPT = f"the-plan-for-the-garden-party-{secrets.token_hex(6)}"


def _events(envelopes: list[bytes]) -> list[dict]:
    out = []
    for raw in envelopes:
        lines = raw.decode().split("\n")
        for i, line in enumerate(lines[1:], start=1):
            try:
                header = json.loads(line)
            except ValueError:
                continue
            if isinstance(header, dict) and header.get("type") == "event" and i + 1 < len(lines):
                out.append(json.loads(lines[i + 1]))
    return out


class ScrubTest(unittest.TestCase):
    def test_an_event_keeps_no_key_content_path_or_local_variable(self):
        from graph.messages import CodedMessage
        from hosts.mac import crash_reports

        class Coded(CodedMessage, RuntimeError):
            pass

        home = os.path.expanduser("~")
        engine_file = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(crash_reports.__file__))),
                                   "engine", "runs.py")
        event = {
            "level": "error", "server_name": "Someones-MacBook", "user": {"id": "u1"},
            "request": {"url": "http://engine/api/v1/generate-text-stream", "data": DECOY_PROMPT},
            "extra": {"prompt": DECOY_PROMPT}, "breadcrumbs": {"values": [{"message": DECOY_PROMPT}]},
            "contexts": {"os": {"name": "Darwin"}, "trace": {"trace_id": "t"}, "device": {"name": "Someones-MacBook"}},
            "logentry": {"message": "Stream: unhandled exception — %s", "formatted": f"boom {DECOY_KEY}",
                         "params": [DECOY_PROMPT]},
            "exception": {"values": [{"type": "AuthenticationError", "value": f"Incorrect key {DECOY_KEY} for {DECOY_PROMPT}",
                                      "stacktrace": {"frames": [{
                                          "filename": engine_file, "abs_path": engine_file,
                                          "function": "run", "lineno": 3, "vars": {"key": DECOY_ANTHROPIC},
                                          "context_line": f"key = '{DECOY_ANTHROPIC}'"}]}}]},
        }
        out = crash_reports.scrub(event, {"exc_info": (RuntimeError, RuntimeError("x"), None)}, "0.1.0")
        text = json.dumps(out)
        for decoy in (DECOY_KEY, DECOY_ANTHROPIC, DECOY_PROMPT, home, "Someones-MacBook", "http://engine"):
            self.assertNotIn(decoy, text)
        frame = out["exception"]["values"][0]["stacktrace"]["frames"][0]
        self.assertEqual(frame["filename"], os.path.join("engine", "runs.py"))
        self.assertEqual(out["exception"]["values"][0]["value"], "")
        self.assertEqual(out["logentry"], {"message": "Stream: unhandled exception — %s"})
        self.assertEqual(out["tags"], {"component": "sidecar", "engine": "0.1.0"})

        coded = crash_reports.scrub({"exception": {"values": [{"type": "Coded", "value": "x"}]}},
                                    {"exc_info": (None, Coded("TOOL_CALL_DENIED", tool="files · read"), None)}, "0.1.0")
        self.assertEqual(coded["exception"]["values"][0]["value"], "TOOL_CALL_DENIED")

    def test_only_error_events_go(self):
        from hosts.mac import crash_reports

        self.assertIsNone(crash_reports.scrub({"type": "transaction"}, {}, "0.1.0"))


class GuardedLogTest(unittest.TestCase):
    """The log's guard (content_logging) and the SDK both take what nobody caught; Electron gets it once, the log without its text."""

    SCRIPT = """
import os, sys, threading, types
os.environ["APP_ENV"] = "mac"
from hosts.mac.__main__ import _log_to_stderr
_log_to_stderr()
from hosts.mac import crash_reports
crash_reports._post = lambda host, body: print(body.hex(), flush=True)
crash_reports.start(types.SimpleNamespace(crash_reports=True), None, "1.0")

def fail(error):
    raise error

for error in (ValueError("about the garden-party"), SystemExit(0)):
    thread = threading.Thread(target=fail, args=(error,))
    thread.start()
    thread.join()
fail(RuntimeError("about the garden-party"))
"""

    def test_what_nobody_caught_is_reported_once_and_logged_without_its_text(self):
        ran = subprocess.run([sys.executable, "-B", "-c", self.SCRIPT], cwd=ENGINE, capture_output=True, text=True, timeout=120)
        self.assertEqual(ran.returncode, 1, ran.stderr[-2000:])
        events = _events([bytes.fromhex(line) for line in ran.stdout.splitlines()])
        self.assertEqual([[value["type"] for value in event["exception"]["values"]] for event in events], [["ValueError"], ["RuntimeError"]])
        self.assertTrue(all(event["exception"]["values"][0]["stacktrace"]["frames"] for event in events))
        self.assertEqual((ran.stderr.count("a thread failed"), ran.stderr.count("uncaught")), (1, 1), ran.stderr)
        self.assertNotIn("garden-party", ran.stderr + json.dumps(events))


class SidecarCrashReportTest(unittest.TestCase):
    def setUp(self):
        self.base = short_dir("eng")
        self.script = Script()
        self.sidecar = Sidecar(self.base)
        self.host = FakeHost(self.sidecar.host_socket, self.sidecar.token, self.script).start()

    def tearDown(self):
        self.sidecar.stop()
        self.host.stop()
        cleanup(self.base)

    def wait_reports(self, count: int = 1, timeout: float = 20.0) -> list[dict]:
        deadline = time.time() + timeout
        while time.time() < deadline and len(self.script.crash_reports) < count:
            time.sleep(0.2)
        return _events(self.script.crash_reports)

    def assert_clean(self, *also: str) -> None:
        raw = b"\n".join(self.script.crash_reports).decode()
        for decoy in (DECOY_KEY, DECOY_ANTHROPIC, DECOY_PROMPT, os.path.expanduser("~"), self.sidecar.data_dir, *also):
            self.assertNotIn(decoy, raw)

    def test_a_crash_at_startup_reaches_electron_scrubbed(self):
        data_dir = os.path.join(self.sidecar.data_dir, DECOY_KEY[:20], "data")
        os.makedirs(data_dir)
        with open(os.path.join(data_dir, "engine.sqlite"), "wb") as f:
            f.write(f"not a database {DECOY_KEY} {DECOY_PROMPT}".encode() * 200)
        line = self.sidecar.launch_line(dataDir=data_dir, crashReports=True)
        out = self.sidecar.run(line)
        self.assertEqual(out.returncode, exit_codes.STARTUP, out.stderr[-2000:])
        events = self.wait_reports()
        self.assertTrue(events, "the startup failure was reported")
        self.assertTrue(any(v.get("type") for e in events for v in (e.get("exception") or {}).get("values") or []))
        self.assertTrue(all(e["release"] == f"engine@{self.sidecar.version}" for e in events))
        self.assert_clean(data_dir, DECOY_KEY[:20])
        self.assertEqual(set(self.script.partitions), {"local"})

    def test_a_failed_turn_is_reported_without_the_key_or_the_prompt_and_nothing_goes_when_off(self):
        for on in (True, False):
            with self.subTest(crash_reports=on):
                self.sidecar.stop()
                self.script.crash_reports.clear()
                self.sidecar.spawn(self.sidecar.launch_line(crashReports=on))
                self.sidecar.wait_ready()
                prompt = f"BOOM {DECOY_PROMPT}"
                self.script.fail_with["BOOM"] = (401, {"error": {
                    "message": f"Incorrect API key provided: {DECOY_KEY}. You asked: {prompt}",
                    "type": "invalid_request_error", "code": "invalid_api_key"}})
                body = {"aiConfig": {"aiVendor": "OPENAI", "model": "gpt-test"},
                        "prompt": {"prompt": prompt, "instructionId": "", "instructionVersion": ""},
                        "selectedResponseId": "", "conversationId": "", "client": "mac", "generationId": f"gen-{on}"}
                response, frames = stream_turn(self.sidecar, body)
                self.assertEqual(response.status_code, 200)
                done = next(f for f in frames if f["t"] == "done")
                self.assertEqual(done["status"], "error", frames)
                if on:
                    events = self.wait_reports()
                    self.assertTrue(events, "the failed turn was reported")
                    self.assertTrue(all(e.get("level") in ("error", "fatal") for e in events))
                    self.assert_clean()
                    self.assertTrue(all(len(e["event_id"]) == 32 for e in events))
                else:
                    time.sleep(3)
                    self.assertEqual(self.script.crash_reports, [])


if __name__ == "__main__":
    unittest.main()
