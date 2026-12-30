"""The sidecar logs no user content (UA-645): APP_ENV "mac", which
hosts/mac/__main__.py sets, keeps prompts, replies and memories out of the
log as "production" does; and a stream's failure is logged as its class and
kind with the frames, never as the vendor's text, which quotes what it was
sent. Nothing else the process writes to stderr, which is the app's
engine.log, has an exception's text either (UA-909)."""
import importlib
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

import content_logging
import streaming
from hosts.mac import exit_codes
from hosts.mac.__main__ import LOG_MARK
from hosts.mac.tests.harness import Sidecar, cleanup, short_dir

ENGINE = Path(__file__).resolve().parents[3]
WORD = "zebra"


def _flag(app_env):
    env = {k: v for k, v in os.environ.items() if k != "APP_ENV"}
    if app_env is not None:
        env["APP_ENV"] = app_env
    with mock.patch.dict(os.environ, env, clear=True):
        return importlib.reload(content_logging).LOG_USER_CONTENT


class ContentLoggingTest(unittest.TestCase):
    def tearDown(self):
        importlib.reload(content_logging)

    def test_the_mac_and_production_log_no_content_and_development_does(self):
        self.assertFalse(_flag("mac"))
        self.assertFalse(_flag("production"))
        self.assertTrue(_flag("development"))
        self.assertTrue(_flag(None))

    def test_redact_hides_the_value_where_content_logging_is_off(self):
        with mock.patch.dict(os.environ, {"APP_ENV": "mac"}):
            module = importlib.reload(content_logging)
            self.assertEqual(module.redact("the plan for the garden party"), "<redacted>")


class StreamErrorLogTest(unittest.TestCase):
    VENDOR_TEXT = "Incorrect API key provided: sk-decoy. You asked: the-plan-for-the-garden-party"

    def _failure(self):
        def ask_the_vendor():
            raise RuntimeError(self.VENDOR_TEXT)

        try:
            ask_the_vendor()
        except RuntimeError as e:
            return e

    def test_where_content_logging_is_off_the_log_has_the_class_the_kind_and_the_frames_only(self):
        error = self._failure()
        with mock.patch.object(streaming, "LOG_USER_CONTENT", False), self.assertLogs("streaming", level="ERROR") as logs:
            streaming.log_stream_failure(error, "auth")
        text = "\n".join(logs.output)
        self.assertIn("RuntimeError (auth)", text)
        self.assertIn("ask_the_vendor", text)
        self.assertNotIn("garden-party", text)
        self.assertNotIn("sk-decoy", text)

    def test_development_keeps_the_text(self):
        error = self._failure()
        with mock.patch.object(streaming, "LOG_USER_CONTENT", True), self.assertLogs("streaming", level="ERROR") as logs:
            streaming.log_stream_failure(error, "auth")
        self.assertIn("garden-party", "\n".join(logs.output))


class FailedStatementTest(unittest.TestCase):
    """DBOS keeps a run's inputs and results in SQL parameters, and logs a statement that failed with SQLAlchemy's text of it."""

    SCRIPT = """
import logging, sys, sqlalchemy
from hosts.mac import config, engine_version, use_mac_bindings
config.set_current(config.parse(sys.stdin.readline(), engine_version()))
use_mac_bindings()
import hosts.mac.durability
from dbos import DBOS
from dbos._dbos import _get_dbos_instance
DBOS.launch()
try:
    with _get_dbos_instance()._sys_db.engine.begin() as connection:
        connection.execute(sqlalchemy.text("INSERT INTO gone VALUES (:reply)"), {"reply": "about zebra"})
except Exception as e:
    logging.error("%s", e, exc_info=True)
DBOS.destroy()
"""

    def test_its_error_has_no_parameters_even_without_the_guard(self):
        base = short_dir("log")
        self.addCleanup(cleanup, base)
        sidecar = Sidecar(base)
        ran = subprocess.run([sys.executable, "-B", "-c", self.SCRIPT], cwd=sidecar.root, input=sidecar.launch_line(), capture_output=True, text=True,
                             timeout=120, env={**sidecar.env, "APP_ENV": "development"})
        out = ran.stdout + ran.stderr
        self.assertEqual(ran.returncode, 0, out[-2000:])
        self.assertIn("INSERT INTO gone", out)
        self.assertEqual([line for line in out.split("\n") if "zebra" in line], [])


class StderrTest(unittest.TestCase):
    """The process as the app starts it, with an API that fails."""

    LINES = f"""
import logging, sys, threading, traceback, warnings
from hosts.mac import bootstrap

def prepare(launch, own):
    from dbos._logger import dbos_logger, init_logger
    init_logger()
    import litellm
    for name in ("hosts.mac.sync.engine", "encoding_library.utils.retry", "asyncio", "dbos", "LiteLLM"):
        try:
            raise ValueError("about {WORD}")
        except ValueError as e:
            logging.getLogger(name).error("handed: %s", e, exc_info=True)
            logging.getLogger(name).error(f"made: {{e}}")
    logging.getLogger("hosts.mac").error("%d of them", ValueError("about {WORD}"))
    def fail():
        raise ValueError("about {WORD}")
    try:
        fail()
    except ValueError:
        traceback.print_exc()
    warnings.warn("about {WORD}")
    thread = threading.Thread(target=fail)
    thread.start()
    thread.join()

    async def app(scope, receive, send):
        if scope["type"] == "http":
            raise ValueError("about {WORD}")
        await receive()
        await send({{"type": "lifespan.startup.complete"}})
        await receive()
        await send({{"type": "lifespan.shutdown.complete"}})

    return app, None, None

bootstrap.prepare = prepare
from hosts.mac.__main__ import main
main()
"""

    def test_nothing_the_process_writes_has_an_exceptions_text(self):
        base = short_dir("log")
        self.addCleanup(cleanup, base)
        sidecar = Sidecar(base)
        env = {k: v for k, v in sidecar.env.items() if k not in ("APP_ENV", "LOG_LEVEL")}
        proc = subprocess.Popen([sys.executable, "-B", "-c", self.LINES], cwd=ENGINE, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True)
        self.addCleanup(proc.kill)
        proc.stdin.write(sidecar.launch_line())
        proc.stdin.close()
        proc.stdin = None
        deadline = time.time() + 60
        while not os.path.exists(sidecar.api_socket) and proc.poll() is None and time.time() < deadline:
            time.sleep(0.1)
        with sidecar.client() as client:
            self.assertEqual(client.get("/").status_code, 500)
        proc.terminate()
        out, _ = proc.communicate(timeout=30)

        self.assertIn(WORD, out, "what a library prints itself")
        self.assertIn(f"LOG_MARK = '\\u{ord(LOG_MARK):04x}'", (ENGINE.parent / "desktop-app/src/engine/contract.ts").read_text())
        out = "\n".join(line.removeprefix(LOG_MARK) for line in out.split("\n") if line.startswith(LOG_MARK))
        self.assertNotIn(WORD, out)
        self.assertGreaterEqual(out.count("handed: ValueError"), 5, out)
        self.assertGreaterEqual(out.count("made: ValueError"), 5, out)
        for said in ("(dbos:", "LiteLLM", "a line whose values don't fit: %d of them", "a thread failed", "Exception in ASGI application", "UserWarning at <string>:", "ErrorWithoutText: ValueError"):
            self.assertIn(said, out)

    def test_an_error_nobody_caught_ends_the_process_without_its_text(self):
        script = f"import os; os.environ['APP_ENV'] = 'mac'\nfrom hosts.mac.__main__ import _log_to_stderr\n_log_to_stderr()\nraise ValueError('about {WORD}')"
        ran = subprocess.run([sys.executable, "-B", "-c", script], cwd=ENGINE, capture_output=True, text=True, timeout=60)
        self.assertEqual(ran.returncode, 1)
        self.assertNotIn(WORD, ran.stdout + ran.stderr)
        self.assertIn(f"{LOG_MARK}encoding_library.observability.logging_util.ErrorWithoutText: ValueError\n", ran.stderr)
        self.assertIn("CRITICAL engine: uncaught", ran.stderr)

    def test_why_the_engine_cannot_start_is_a_line_of_the_log(self):
        ran = subprocess.run([sys.executable, "-B", "-m", "hosts.mac"], cwd=ENGINE, input="no launch line\n", capture_output=True, text=True, timeout=60)
        self.assertEqual(ran.returncode, exit_codes.BAD_LAUNCH)
        self.assertEqual(ran.stderr.split("\n")[-2], f"{LOG_MARK}engine: the launch line is not JSON")


if __name__ == "__main__":
    unittest.main()
