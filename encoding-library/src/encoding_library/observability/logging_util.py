"""Structured JSON logging shared by the encoding lambdas and retrieval-server.

One JSON object per line: queryable in CloudWatch Logs Insights and
Grafana/Loki without regex scraping. A contextvar-based request id ties all
lines of one request together (safe across asyncio tasks and Lambda invokes).
"""
from __future__ import annotations

import contextvars
import json
import logging
import re
import time
import traceback
import uuid

from .secret_redaction import redact, redact_value

request_id_var = contextvars.ContextVar("request_id", default=None)

# logging.LogRecord attributes — anything else on the record came from
# `extra=` and is included in the JSON output as a structured field.
_RECORD_FIELDS = {
    "name", "msg", "args", "levelname", "levelno", "pathname", "filename",
    "module", "exc_info", "exc_text", "stack_info", "lineno", "funcName",
    "created", "msecs", "relativeCreated", "thread", "threadName",
    "processName", "process", "taskName", "message", "asctime",
}


def set_request_id(value: str | None = None) -> str:
    """Set (or generate) the request id for the current context."""
    rid = value or uuid.uuid4().hex[:16]
    request_id_var.set(rid)
    return rid


def request_id_from_lambda_event(event) -> str | None:
    """X-Request-Id from an API Gateway lambda event (case-insensitive)."""
    try:
        headers = event.get("headers") or {}
        for key, value in headers.items():
            if key.lower() == "x-request-id":
                return value
    except Exception:
        pass
    return None


# A number, or a name as errors are given one: invalid_api_key, ENOENT, ThrottlingException. A key or an id isn't one.
_CODE = re.compile(r"-?\d{1,6}|[a-z]{2,24}(?:_[a-z]{1,24}){0,5}|[A-Z]{2,24}(?:_[A-Z]{1,24}){0,5}|(?:[A-Z]{1,5}[a-z]{2,20}){1,6}")


class ErrorWithoutText(Exception):
    """Stands in a log record for an exception: `ErrorWithoutText(describe_error(exc))`.
    A host that must keep an exception's text from every handler, not only from
    this formatter, puts it in the exception's place."""


def describe_error(exc: BaseException) -> str:
    """What a log line may say of an exception: its class and the code or HTTP
    status it carries, never its text. A database quotes the filter it was
    given in there and a vendor the text it was sent, and both are a person's
    own words. A stand-in says what the exception it stands for did."""
    if isinstance(exc, ErrorWithoutText):
        return str(exc)
    response = getattr(exc, "response", None)
    # botocore's response is a dict, an HTTP client's an object.
    aws = response.get("Error") if isinstance(response, dict) else None
    found = [("code", aws.get("Code") if isinstance(aws, dict) else getattr(exc, "code", None))]
    found += [("status", getattr(holder, name, None)) for holder in (exc, response) for name in ("status_code", "http_status")]
    for label, value in found:
        if isinstance(value, (int, str)) and not isinstance(value, bool):
            value = str(int(value)) if isinstance(value, int) else value
            if _CODE.fullmatch(value):
                return f"{type(exc).__name__} ({label} {value})"
    return type(exc).__name__


class JsonFormatter(logging.Formatter):
    """One JSON object per record. An exception, as an argument of the line or
    as its traceback, is told by describe_error and its frames, never by its
    text, unless `error_text` is set (a development host). The message, every
    `extra=` field and the traceback go through secret_redaction.redact on the
    way out: a vendor error, an SDK exception printing its request, or an
    upstream echoing a header can all quote a key, and no call site has to
    remember any of that. What it can't see is a text a call site has made
    itself, with str() or in an f-string."""

    def __init__(self, service: str, error_text: bool = False, end: str = ""):
        super().__init__()
        self._service = service
        self._end = end
        self.error_text = error_text

    def formatException(self, ei) -> str:
        if self.error_text or ei[1] is None:
            return super().formatException(ei)
        frames = "".join(traceback.format_tb(ei[2]))
        return f"Traceback (most recent call last):\n{frames}{describe_error(ei[1])}"

    def _message(self, record: logging.LogRecord) -> str:
        args = record.args
        if args and not self.error_text:
            def told(value):
                return describe_error(value) if isinstance(value, BaseException) else value

            args = {k: told(v) for k, v in args.items()} if isinstance(args, dict) else tuple(told(v) for v in args)
        elif isinstance(record.msg, BaseException) and not self.error_text:
            return describe_error(record.msg)
        return redact(str(record.msg) % args if args else str(record.msg)) or ""

    def format(self, record: logging.LogRecord) -> str:
        return self._line(record) + self._end

    def _line(self, record: logging.LogRecord) -> str:
        entry = {
            "timestamp": time.strftime(
                "%Y-%m-%dT%H:%M:%S", time.gmtime(record.created)
            ) + f".{int(record.msecs):03d}Z",
            "level": record.levelname,
            "logger": record.name,
            "service": self._service,
            "message": self._message(record),
        }
        rid = request_id_var.get()
        if rid:
            entry["request_id"] = rid
        for key, value in record.__dict__.items():
            if key not in _RECORD_FIELDS and not key.startswith("_"):
                entry[key] = describe_error(value) if isinstance(value, BaseException) else redact_value(value)
        if record.exc_info:
            entry["exc_info"] = redact(self.formatException(record.exc_info))
        try:
            return json.dumps(entry, default=str)
        except (TypeError, ValueError):
            return json.dumps({
                "level": record.levelname,
                "logger": record.name,
                "service": self._service,
                "message": self._message(record),
            })


def setup_logging(service: str, level: int = logging.INFO) -> None:
    """Route root logging through the JSON formatter.

    Reuses existing root handlers when present (the Lambda runtime pre-installs
    one that must keep being used), otherwise installs a stream handler.
    """
    root = logging.getLogger()
    root.setLevel(level)
    if root.handlers:
        for handler in root.handlers:
            # The Lambda runtime's handler writes what the formatter gives and no line break. Without one, CloudWatch
            # keeps the line and whatever is printed after it as one event, and finds the fields of neither.
            ends_lines = isinstance(handler, logging.StreamHandler)
            handler.setFormatter(JsonFormatter(service, end="" if ends_lines else "\n"))
    else:
        handler = logging.StreamHandler()
        handler.setFormatter(JsonFormatter(service))
        root.addHandler(handler)
