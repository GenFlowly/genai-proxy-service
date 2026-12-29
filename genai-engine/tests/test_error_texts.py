"""An exception's text quotes what a vendor or a database was sent, so no log line of the cloud host
has it: content_logging.guard_error_texts, and the lines that build their text themselves."""
import io
import json
import logging
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

import content_logging
from content_logging import describe_error, guard_error_texts, without_error_texts
from encoding_library.observability import JsonFormatter

ENGINE = Path(__file__).resolve().parents[1]
WORD = "zebra"


class Refused(Exception):
    code = 1100


def lines(log) -> list[dict]:
    """What a guarded handler writes of `log(logger)`."""
    out = io.StringIO()
    handler = logging.StreamHandler(out)
    handler.setFormatter(JsonFormatter("test"))
    handler.addFilter(without_error_texts)
    logger = logging.getLogger("tests.error_texts")
    logger.addHandler(handler)
    logger.propagate = False
    logger.setLevel(logging.INFO)
    try:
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
                    raise error
                except Refused as cause:
                    raise ValueError(f"about {WORD}") from cause
            except ValueError as e:
                logger.exception("failed")
                logger.error("failed: %s", e, exc_info=e)
            logger.info("a plain line of %s", "text")
            logger.error("without args")

        told = lines(log)
        self.assertNotIn(WORD, json.dumps(told))
        self.assertEqual([line["message"] for line in told], ["Milvus: Refused (code 1100) (7)", "Milvus: Refused (code 1100)", "Refused (code 1100)", "failed",
                                                              "failed: ValueError", "a plain line of text", "without args"])
        for line in told[3:5]:
            self.assertIn("test_error_texts.py", line["exc_info"])
            self.assertTrue(line["exc_info"].endswith("ErrorWithoutText: ValueError"), line)

    def test_a_code_is_named_only_when_it_is_one(self):
        for told, described in (({"code": "invalid_api_key"}, "Refused (code invalid_api_key)"), ({"code": f"no {WORD}", "status_code": 400}, "Refused (status 400)"),
                                ({"code": None}, "Refused"), ({"code": None, "response": {"Error": {"Code": "Throttling", "Message": WORD}}}, "Refused (code Throttling)")):
            error = Refused(WORD)
            error.__dict__.update(told)
            with self.subTest(told=told):
                self.assertEqual(describe_error(error), described)

    def test_the_guard_is_on_outside_development_and_dbos_is_under_it(self):
        for content in (False, True):
            handler = logging.StreamHandler(io.StringIO())
            handler.setFormatter(JsonFormatter("test"))
            dbos = logging.Logger("dbos")
            with self.subTest(content=content), mock.patch.object(content_logging, "LOG_USER_CONTENT", content), \
                    mock.patch("content_logging.logging.getLogger", side_effect=lambda name=None: dbos if name else mock.Mock(handlers=[handler])):
                guard_error_texts()
            self.assertEqual([without_error_texts in place.filters for place in (handler, dbos)], [not content] * 2)

    def test_the_cloud_host_puts_it_in_place(self):
        """The app as production starts it, up to the point where it would serve."""
        script = (f"import sys; sys.path[:0] = {[str(ENGINE), str(ENGINE / 'engine'), str(ENGINE / 'hosts' / 'cloud')]!r}\n"
                  "import app, logging\n"
                  "for name in ('graph.nodes.memory', 'encoding_library.utils.retry', 'dbos'):\n"
                  f"    logging.getLogger(name).error('failed: %s', ValueError('about {WORD}'), exc_info=ValueError('about {WORD}'))\n")
        env = {k: v for k, v in os.environ.items() if k not in ("DATABASE_URL", "LOG_LEVEL")}
        ran = subprocess.run([sys.executable, "-B", "-c", script], cwd=ENGINE, env={**env, "APP_ENV": "production"}, capture_output=True, text=True, timeout=120)
        self.assertEqual(ran.returncode, 0, ran.stderr[-2000:])
        self.assertNotIn(WORD, ran.stdout + ran.stderr)
        self.assertGreaterEqual((ran.stdout + ran.stderr).count("failed: ValueError"), 2)


class LineTest(unittest.TestCase):
    def test_no_line_builds_its_text_from_an_exceptions(self):
        """The guard sees an exception, not a string made of one."""
        made = re.compile(r"logger\.\w+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*?(?:\bstr\((?:e|exc|error|err)\)|\brepr\((?:e|exc|error|err)\)|\{(?:e|exc|error|err)[}!:]|\berror_text\(|safe_client\.redact\((?:e|exc)\b)")
        found = [f"{path.relative_to(ENGINE)}:{text[:at.start()].count(chr(10)) + 1}"
                 for folder in ("engine", "hosts/cloud", "ports") for path in sorted((ENGINE / folder).rglob("*.py"))
                 for text in [path.read_text()] for at in made.finditer(text)]
        self.assertEqual(found, [])


if __name__ == "__main__":
    unittest.main()
