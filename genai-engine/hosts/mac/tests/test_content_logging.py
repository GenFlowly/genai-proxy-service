"""The sidecar logs no user content (UA-645): APP_ENV "mac", which
hosts/mac/__main__.py sets, keeps prompts, replies and memories out of the
log as "production" does; and a stream's failure is logged as its class and
kind with the frames, never as the vendor's text, which quotes what it was
sent."""
import importlib
import os
import subprocess
import sys
import unittest
from unittest import mock

import content_logging
import streaming
from hosts.mac.tests.harness import Sidecar, cleanup, short_dir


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
        self.assertEqual([line for line in out.splitlines() if "zebra" in line], [])


if __name__ == "__main__":
    unittest.main()
