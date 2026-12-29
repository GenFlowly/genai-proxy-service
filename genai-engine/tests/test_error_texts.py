"""An exception's text quotes what a vendor or a database was sent, so no log line has it, of the cloud
host or the Mac's (hosts/mac/tests/test_content_logging.py): content_logging.guard_error_texts, and the lines that build their text themselves."""
import contextlib
import importlib.util
import io
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import traceback
import unittest
import uuid
import warnings
from pathlib import Path
from unittest import mock

import content_logging
from content_logging import ErrorWithoutText, describe_error, guard_error_texts, without_error_texts
from encoding_library import observability
from encoding_library.observability import JsonFormatter

ENGINE = Path(__file__).resolve().parents[1]
WORD = "zebra"


class Refused(Exception):
    code = 1100


def fail(error: Exception, file: str = "/app/graph/nodes/memory.py"):
    """Raises `error` in a frame of `file`, as production names it: the redactor cuts a path that looks like a key, which this checkout's may."""
    exec(compile("raise error", file, "exec"), {"error": error})


@contextlib.contextmanager
def guarded(content: bool = False):
    """A process with the guard, for as long as this lasts."""
    with mock.patch.object(logging.Logger, "handle", logging.Logger.handle), mock.patch.object(sys, "excepthook"), \
            mock.patch.object(sys, "unraisablehook"), mock.patch.object(threading, "excepthook"), mock.patch.object(logging, "raiseExceptions", True), \
            mock.patch.object(warnings, "showwarning", warnings.showwarning), mock.patch("content_logging.LOG_USER_CONTENT", content):
        guard_error_texts()
        yield


def lines(log, name: str = "tests.error_texts") -> list[dict]:
    """What a handler of a guarded process writes of `log(logger)`."""
    out = io.StringIO()
    handler = logging.StreamHandler(out)
    handler.setFormatter(JsonFormatter("test"))
    logger = logging.getLogger(name)
    logger.addHandler(handler)
    logger.propagate = False
    logger.setLevel(logging.INFO)
    try:
        with guarded():
            log(logger)
    finally:
        logger.removeHandler(handler)
        logger.propagate = True
    return [json.loads(line) for line in out.getvalue().splitlines()]


class GuardTest(unittest.TestCase):
    def test_an_exception_is_told_by_class_and_code_and_no_line_is_dropped(self):
        error = Refused(f'note_value like "%{WORD}%"')

        def log(logger):
            logger.warning("Milvus: %s (%d)", error, 7)
            logger.warning("Milvus: %(e)s", {"e": error})
            logger.error(error)
            try:
                try:
                    fail(error)
                except Refused as cause:
                    raise ValueError(f"about {WORD}") from cause
            except ValueError as e:
                logger.exception("failed")
                logger.error("failed: %s", e, exc_info=e)
            logger.info("a plain line of %s", "text", extra={"cause": error})
            logger.error("without args")

        told = lines(log)
        self.assertNotIn(WORD, json.dumps(told))
        self.assertEqual([line["message"] for line in told], ["Milvus: Refused (code 1100) (7)", "Milvus: Refused (code 1100)", "Refused (code 1100)", "failed",
                                                              "failed: ValueError", "a plain line of text", "without args"])
        self.assertEqual(told[5]["cause"], "Refused (code 1100)")
        for line in told[3:5]:
            self.assertTrue(line["exc_info"].endswith("\nValueError"), line)

    def test_an_exception_with_a_code_is_told_with_it_also_when_another_led_to_it(self):
        def log(logger):
            try:
                try:
                    fail(ValueError(f"about {WORD}"))
                except ValueError as cause:
                    raise Refused(f"about {WORD}") from cause
            except Refused:
                logger.exception("failed")

        told = lines(log)[0]
        self.assertNotIn(WORD, json.dumps(told))
        self.assertTrue(told["exc_info"].endswith("\nRefused (code 1100)"), told)

    def test_the_library_decides_what_a_line_says(self):
        """With a library that doesn't know the stand-in, the rule here says the same."""
        self.assertIs(describe_error, observability.describe_error)
        with mock.patch.dict(sys.modules), mock.patch.object(observability, "ErrorWithoutText", create=True):
            del observability.ErrorWithoutText
            source = importlib.util.spec_from_file_location("older_content_logging", content_logging.__file__)
            older = importlib.util.module_from_spec(source)
            source.loader.exec_module(older)
        self.assertIsNot(older.describe_error, describe_error)
        for code in (1100, "invalid_api_key", "ENOENT", "CU-20418", None, "a1B2" * 8):
            error = Refused(WORD)
            error.code = code
            with self.subTest(code=code):
                self.assertEqual(older.describe_error(error), describe_error(error))

    def test_the_frames_stay_readable(self):
        def log(logger):
            try:
                fail(ValueError(f"about {WORD}"))
            except ValueError:
                logger.exception("failed")

        self.assertIn('File "/app/graph/nodes/memory.py", line 1, in <module>', lines(log)[0]["exc_info"])

    def test_a_text_a_library_made_of_an_exception_is_found_while_it_is_handled(self):
        """DBOS says `f"Error executing workflow {id}: {e}"`, and SQLAlchemy's text has the statement's parameters."""
        def log(logger):
            try:
                try:
                    fail(Refused(f"[parameters: {WORD}]"))
                except Refused as cause:
                    raise ValueError(f"the statement failed: {cause}") from cause
            except ValueError as e:
                logger.error(f"Error executing workflow 7: {e}")
                logger.error(f"Error executing workflow 7: {e!r}")
                logger.warning(f"100% of them: {traceback.format_exc()}")
                logger.warning("The cause was %s", str(e.__cause__))
                logger.warning("It had %s", [str(e.__cause__)])
                logger.warning("%d of them", e)
                logger.warning("nothing of it")
            group = ExceptionGroup("two", [ValueError(f"one about {WORD}")])
            logger.error(f"a task failed: {group.exceptions[0]}", exc_info=group)

        told = [line["message"] for line in lines(log)]
        self.assertNotIn(WORD, json.dumps(told))
        self.assertEqual(told[:2] + told[3:], ["Error executing workflow 7: ValueError"] * 2 + ["The cause was Refused (code 1100)", "It had ['Refused (code 1100)']", "a line whose values don't fit: %d of them",
                                                                                                         "nothing of it", "a task failed: ValueError"])
        self.assertIn('File "/app/graph/nodes/memory.py"', told[2])

    def test_an_exception_inside_the_values_of_a_line_is_found_also_when_none_is_handled(self):
        error = Refused(f"about {WORD}")

        def log(logger):
            logger.warning("list %s", [error])
            logger.warning("tuple %s", (error, 1))
            logger.warning("dict %s", {"a": {"b": {error}}})
            logger.warning("extra", extra={"tried": [error], "last": {"error": error}})

        told = lines(log)
        self.assertNotIn(WORD, json.dumps(told))
        self.assertEqual([line["message"] for line in told], ["list ['Refused (code 1100)']", "tuple ('Refused (code 1100)', 1)", "dict {'a': {'b': {'Refused (code 1100)'}}}", "extra"])
        self.assertEqual((told[3]["tried"], told[3]["last"]), (["Refused (code 1100)"], {"error": "Refused (code 1100)"}))

    def test_a_librarys_line_with_a_piece_of_the_text_is_left_out(self):
        text, run = f"what was asked about the {WORD} in Lisbon", str(uuid.uuid4())
        line = 'logger.error(f"Failed ({str(error)[:30]}...)")\nlogger.error("Workflow %s failed", run)'

        def written_in(file):
            def log(logger):
                try:
                    fail(Refused(f"{text}, workflow {run}"))
                except Refused as error:
                    exec(compile(line, file, "exec"), {"logger": logger, "error": error, "run": run})

            return [told["message"] for told in lines(log)]

        for file in (f"/usr/local/lib/python{sys.version_info[0]}.{sys.version_info[1]}/site-packages/dbos/_queue.py", os.path.join(os.path.dirname(os.__file__), "asyncio", "base_events.py")):
            with self.subTest(file=file):
                self.assertEqual(written_in(file), ["a line that quotes an error: Refused (code 1100)", f"Workflow {run} failed"])

    def test_a_thread_that_leaves_has_not_failed(self):
        def log(logger):
            for end in (SystemExit(WORD), ValueError(WORD)):
                thread = threading.Thread(target=fail, args=(end,))
                thread.start()
                thread.join()

        self.assertEqual([line["message"] for line in lines(log, "engine")], ["a thread failed"])

    def test_an_exception_the_guard_cannot_read_fails_no_log_call(self):
        class Odd(Exception):
            @property
            def code(self):
                raise RuntimeError(WORD)

        told = lines(lambda logger: logger.error("failed: %s", Odd(WORD)))
        self.assertEqual([line["message"] for line in told], ["a line the guard could not read (RuntimeError)"])

    def test_a_code_is_named_only_when_it_is_one(self):
        key = "".join(("sk", "-", "proj", "-", "a1B2" * 5))
        for told, described in (({"code": "invalid_api_key"}, "Refused (code invalid_api_key)"), ({"code": f"no {WORD}", "status_code": 400}, "Refused (status 400)"),
                                ({"code": None}, "Refused"), ({"code": None, "response": {"Error": {"Code": "Throttling", "Message": WORD}}}, "Refused (code Throttling)"),
                                ({"code": "ProvisionedThroughputExceededException"}, "Refused (code ProvisionedThroughputExceededException)"), ({"code": -32000}, "Refused (code -32000)"),
                                ({"code": "ENOENT"}, "Refused (code ENOENT)"), ({"code": key}, "Refused"), ({"code": key.replace("-", "_")}, "Refused"),
                                ({"code": "a1B2" * 8}, "Refused"), ({"code": "QwErTyUiOpAsDfGh"}, "Refused"), ({"code": uuid.uuid4().hex}, "Refused"), ({"code": str(uuid.uuid4())}, "Refused"),
                                ({"code": "CU-20418"}, "Refused"), ({"code": "conv_7f3a"}, "Refused"), ({"code": 20260101120000}, "Refused")):
            error = Refused(WORD)
            error.__dict__.update(told)
            with self.subTest(told=told):
                self.assertEqual(describe_error(error), described)

    def test_the_guard_is_on_outside_development_only(self):
        plain = logging.Logger.handle, sys.excepthook
        for content in (False, True):
            with self.subTest(content=content), mock.patch("content_logging.logging.getLogger", return_value=mock.Mock(handlers=[])), guarded(content):
                self.assertEqual(logging.Logger.handle is plain[0], content)
        self.assertEqual((logging.Logger.handle, sys.excepthook), plain)

    def test_a_record_keeps_its_exception_only_where_the_crash_reports_take_it(self):
        error = ValueError(f"about {WORD}")
        for keep in (False, True):
            record = without_error_texts(logging.LogRecord("x", logging.ERROR, "f", 1, "failed: %s", (error,), (ValueError, error, None)), keep)
            with self.subTest(keep=keep):
                self.assertEqual(record.exc_info[1] is error, keep)
                self.assertEqual(logging.Formatter().format(record), f"failed: ValueError\n{ErrorWithoutText.__module__}.ErrorWithoutText: ValueError")

    CLOUD = f"""
import asyncio, logging, os, runpy, sys, threading, uvicorn, warnings
uvicorn.run = lambda app, **served: uvicorn.Config(app, **served).load()
runpy.run_path(os.path.join("hosts", "cloud", "app.py"), run_name="__main__")
from dbos._logger import init_logger
init_logger()
import litellm

def handled(name):
    try:
        raise ValueError("about {WORD}")
    except ValueError as e:
        logging.getLogger(name).error("handed by %s: %s", name, e, exc_info=True)
        logging.getLogger(name).error(f"made by {{name}}: {{e}}")
        logging.getLogger(name).error("two values, one given: %s %s", e)
        warnings.warn(f"warned by {{name}}: {{e}}")
    warnings.warn("about {WORD}")

logging.setLogRecordFactory(lambda *args, **kwargs: logging.LogRecord(*args, **kwargs))
later = logging.getLogger("later")
later.addHandler(logging.StreamHandler(sys.stdout))
for name in ("graph.nodes.memory", "dbos", "LiteLLM", "uvicorn.error", "later"):
    handled(name)

from pydantic import BaseModel
class Reply(BaseModel):
    count: int
Reply.model_construct(count="about {WORD}").model_dump()

def fail():
    raise ValueError("about {WORD}")

async def fail_too():
    fail()

async def tasks():
    task = asyncio.create_task(fail_too(), name="lost")
    await asyncio.sleep(0)
    del task

thread = threading.Thread(target=fail)
thread.start()
thread.join()
asyncio.run(tasks())
print("before the end", flush=True)
fail()
"""

    def test_nothing_the_cloud_host_writes_has_an_exceptions_text(self):
        """The app as production starts it, up to the point where it would serve, with the libraries that bring handlers of their own."""
        env = {k: v for k, v in os.environ.items() if k not in ("DATABASE_URL", "LOG_LEVEL")}
        paths = os.pathsep.join(str(ENGINE / folder) for folder in ("", "engine", "hosts/cloud"))
        ran = subprocess.run([sys.executable, "-B", "-c", self.CLOUD], cwd=ENGINE, env={**env, "APP_ENV": "production", "PYTHONPATH": paths, "PORT": "0"},
                             capture_output=True, text=True, timeout=120)
        out = ran.stdout + ran.stderr
        self.assertEqual(ran.returncode, 1, out[-2000:])
        self.assertIn("before the end", out, out[-2000:])
        self.assertNotIn(WORD, out)
        for name in ("graph.nodes.memory", "dbos", "LiteLLM", "uvicorn.error", "later"):
            self.assertIn(f"handed by {name}: ValueError", out)
            self.assertIn(f"made by {name}: ValueError", out)
        served = [line for line in out.splitlines() if "handed by uvicorn.error" in line]
        self.assertEqual([json.loads(line)["logger"] for line in served], ["uvicorn.error"])
        for said in ("UserWarning at <string>:", "pydantic/main.py:", "a thread failed", "Task exception was never retrieved", "uncaught"):
            self.assertIn(said, out)


class FailedStatementTest(unittest.TestCase):
    """DBOS keeps a run's inputs and results in SQL parameters, and logs a statement that failed with SQLAlchemy's text of it."""

    HOST = "import hosts.cloud, durable_runtime"
    FAILS = f"""
import logging, sqlalchemy
from dbos import DBOS
from dbos._dbos import _get_dbos_instance
DBOS.launch()
try:
    with _get_dbos_instance()._sys_db.engine.begin() as connection:
        connection.execute(sqlalchemy.text("INSERT INTO gone VALUES (:reply)"), {{"reply": "about {WORD}"}})
except Exception as e:
    logging.error("%s", e, exc_info=True)
DBOS.destroy()
"""

    def test_its_error_has_no_parameters_even_without_the_guard(self):
        with tempfile.TemporaryDirectory() as folder:
            ran = subprocess.run([sys.executable, "-B", "-c", f"{self.HOST}\n{self.FAILS}"], cwd=ENGINE, capture_output=True, text=True, timeout=120,
                                 env={**os.environ, "APP_ENV": "development", "DATABASE_URL": f"sqlite:///{folder}/runs.sqlite"})
        out = ran.stdout + ran.stderr
        self.assertEqual(ran.returncode, 0, out[-2000:])
        self.assertIn("INSERT INTO gone", out)
        self.assertEqual([line for line in out.splitlines() if WORD in line], [])


class LineTest(unittest.TestCase):
    def test_no_line_builds_its_text_from_an_exceptions(self):
        """The guard sees an exception, not a string made of one."""
        made = re.compile(r"logger\.\w+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*?(?:\bstr\((?:e|exc|error|err)\)|\brepr\((?:e|exc|error|err)\)|\{(?:e|exc|error|err)[}!:]|\berror_text\(|safe_client\.redact\((?:e|exc)\b)")
        found = [f"{path.relative_to(ENGINE)}:{text[:at.start()].count(chr(10)) + 1}"
                 for folder in ("engine", "hosts/cloud", "hosts/mac", "ports") for path in sorted((ENGINE / folder).rglob("*.py")) if "tests" not in path.parts
                 for text in [path.read_text()] for at in made.finditer(text)]
        self.assertEqual(found, [])


if __name__ == "__main__":
    unittest.main()
