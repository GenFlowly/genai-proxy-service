"""Environment gate for log lines that carry user content.

Operational logs (node start/end, counts, models, token usage, errors) stay on
in every environment. Lines that would put conversation content into the log
stream — prompts, system prompts/instructions, LLM responses, memories, user
queries — must check LOG_USER_CONTENT (whole-line content dumps) or pass the
value through redact() (one content field inside an otherwise operational
line), so production never persists user content in logs.

Mirrors the Kotlin proxy's AppConfig convention: APP_ENV == "production"
(set in fly.production.toml) disables content logging, and so does "mac",
the sidecar's (hosts/mac/__main__.py): its log goes to the app's engine.log
and into the diagnostics people send us (UA-645). Anything else — the dev Fly
app (fly.toml) or an unset var on a local machine — enables it.

An exception's text is content too: a vector database quotes the filter it was
given, which holds the words of a search, and a vendor the text it was sent. The
cloud host's guard_error_texts keeps it out of every line that is handed the
exception itself (`"… %s", e`, `exc_info=True`): the class, the code and the
frames stay. A text made of it first (`str(e)`, an f-string) gets past the guard,
so such a line says describe_error(e), or passes the text through redact().
"""

import logging
import os
import re

QUIET_ENVIRONMENTS = frozenset({"production", "mac"})

LOG_USER_CONTENT: bool = (os.getenv("APP_ENV") or "development").strip().lower() not in QUIET_ENVIRONMENTS


def redact(value, limit: int = 200) -> str:
    """The value to interpolate into a log line: the real text (truncated to
    `limit`) in development, a placeholder in production."""
    if not LOG_USER_CONTENT:
        return "<redacted>"
    text = value if isinstance(value, str) else str(value)
    return text if len(text) <= limit else text[:limit] + "…"


_CODE = re.compile(r"[A-Za-z0-9_.-]{1,64}")


def describe_error(e: BaseException) -> str:
    """The exception's class and the code or HTTP status it carries, never its text."""
    response = getattr(e, "response", None)
    # botocore's response is a dict, an HTTP client's an object.
    aws = response.get("Error") if isinstance(response, dict) else None
    found = [("code", aws.get("Code") if isinstance(aws, dict) else getattr(e, "code", None))]
    found += [("status", getattr(holder, "status_code", None)) for holder in (e, response)]
    for label, value in found:
        if isinstance(value, (int, str)) and not isinstance(value, bool):
            value = str(int(value)) if isinstance(value, int) else value
            if _CODE.fullmatch(value):
                return f"{type(e).__name__} ({label} {value})"
    return type(e).__name__


class ErrorWithoutText(Exception):
    """Stands in a traceback for the exception it describes."""


def without_error_texts(record: logging.LogRecord) -> bool:
    """A logging filter that drops no line: it takes the exceptions' texts out of it."""
    def told(value):
        return describe_error(value) if isinstance(value, BaseException) else value

    if isinstance(record.args, dict):
        record.args = {key: told(value) for key, value in record.args.items()}
    elif record.args:
        record.args = tuple(told(value) for value in record.args)
    record.msg = told(record.msg)
    if record.exc_info and record.exc_info[1] is not None and not isinstance(record.exc_info[1], ErrorWithoutText):
        record.exc_info = (ErrorWithoutText, ErrorWithoutText(describe_error(record.exc_info[1])), record.exc_info[2])
        record.exc_text = None
    return True


def guard_error_texts() -> None:
    """Called once by a host when its log handlers are in place. DBOS logs a failed run through a
    handler of its own."""
    handlers = logging.getLogger().handlers
    if LOG_USER_CONTENT:
        for handler in handlers:
            # The library's formatter leaves the texts out unless it is told to keep them.
            handler.formatter.error_text = True
        return
    for place in (*handlers, logging.getLogger("dbos")):
        place.addFilter(without_error_texts)
