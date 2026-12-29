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
given, which holds the words of a search, and a vendor the text it was sent. Every
host calls guard_error_texts, which keeps it out of every line, whichever logger
and handler writes it: an exception is told by its class, its code and its frames,
also one that nobody caught. A text made of an exception (`str(e)`, an f-string, as
libraries write their lines) is found while that exception is being handled or is
handed to the line. After that it is a text like any other, so our own lines never
make one: they say describe_error(e), or pass the text through redact(). What a
library prints itself, past logging, isn't seen either.
"""

import logging
import os
import re
import sys
import threading
import warnings

QUIET_ENVIRONMENTS = frozenset({"production", "mac"})

LOG_USER_CONTENT: bool = (os.getenv("APP_ENV") or "development").strip().lower() not in QUIET_ENVIRONMENTS


def redact(value, limit: int = 200) -> str:
    """The value to interpolate into a log line: the real text (truncated to
    `limit`) in development, a placeholder in production."""
    if not LOG_USER_CONTENT:
        return "<redacted>"
    text = value if isinstance(value, str) else str(value)
    return text if len(text) <= limit else text[:limit] + "…"


# The library decides what a line says of an exception. The Mac's engine has a published library that doesn't know the
# stand-in yet, so there the same rule is here; it goes when the Mac takes the library from this repository.
try:
    from encoding_library.observability import ErrorWithoutText, describe_error
except ImportError:
    # A number, or a name as errors are given one: invalid_api_key, ENOENT, ThrottlingException. A key or an id isn't one.
    _CODE = re.compile(r"-?\d{1,6}|[a-z]{2,24}(?:_[a-z]{1,24}){0,5}|[A-Z]{2,24}(?:_[A-Z]{1,24}){0,5}|(?:[A-Z]{1,5}[a-z]{2,20}){1,6}")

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


# Shorter than this a text is no content and would be found inside other words; a longer piece of one, in a line that
# doesn't quote it whole, is no coincidence.
_SHORTEST_TEXT = 4
_PIECE = 12
_LOOKED_AT = 8_000
# How far into the lists and dicts of a line's values an exception is looked for.
_DEPTH = 4
_UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_LIBRARIES = (os.path.dirname(os.__file__) + os.sep, f"{os.sep}site-packages{os.sep}")
_RECORD_FIELDS = frozenset(vars(logging.LogRecord("", 0, "", 0, "", (), None)))


def _texts(*errors: BaseException | None) -> dict[str, str]:
    """Every text of the `errors` and of what led to them, as a line can quote it, and what is said in its place; the longest first."""
    todo, seen, found = list(errors), set(), {}
    while todo:
        e = todo.pop()
        if e is None or isinstance(e, ErrorWithoutText) or id(e) in seen:
            continue
        seen.add(id(e))
        todo += [e.__cause__, e.__context__, *(e.exceptions if isinstance(e, BaseExceptionGroup) else ())]
        try:
            text = str(e).strip()
            told, quoted = describe_error(e), (text, repr(e), repr(text)[1:-1])
        except Exception:  # an exception that can't make its own text is in no line
            continue
        if len(text) >= _SHORTEST_TEXT and text not in told:
            found.update(dict.fromkeys(quoted, told))
    return dict(sorted(found.items(), key=lambda pair: len(pair[0]), reverse=True))


def _pieces(text: str) -> set[str]:
    text = _UUID.sub("", text[:_LOOKED_AT])
    return {text[i:i + _PIECE] for i in range(len(text) - _PIECE + 1)}


def without_error_texts(record: logging.LogRecord, keep_exception: bool = False) -> logging.LogRecord:
    """The record with the exceptions' texts taken out of all that a handler writes of it; `keep_exception` as in guard_error_texts."""
    raised = record.exc_info[1] if record.exc_info else None
    handled = sys.exc_info()[1]
    texts = _texts(handled, raised)

    def told(value, depth=0):
        if isinstance(value, BaseException):
            return describe_error(value)
        if isinstance(value, str):
            for text, instead in texts.items():
                value = value.replace(text, instead)
        elif depth < _DEPTH and type(value) in (list, tuple, set, frozenset):
            return type(value)(told(one, depth + 1) for one in value)
        elif depth < _DEPTH and type(value) is dict:
            return {key: told(one, depth + 1) for key, one in value.items()}
        return value

    record.msg = told(record.msg)
    record.args = told(record.args)
    for key, value in list(vars(record).items()):
        if key not in _RECORD_FIELDS:
            setattr(record, key, told(value))
    try:
        line = record.getMessage()
    except Exception:  # the handler would leave out a line whose values don't fit
        line = record.msg = f"a line whose values don't fit: {record.msg}"
        record.args = ()
    if texts:
        library = record.pathname.startswith(_LIBRARIES[0]) or _LIBRARIES[1] in record.pathname
        if any(text in line for text in texts) or library and not _pieces(line).isdisjoint(piece for text in texts for piece in _pieces(text)):
            record.msg, record.args = f"a line that quotes an error: {describe_error(raised or handled)}", ()
    if raised is not None and not isinstance(raised, ErrorWithoutText):
        told_info = (ErrorWithoutText, ErrorWithoutText(describe_error(raised)), record.exc_info[2])
        record.exc_text = logging.Formatter().formatException(told_info)
        if not keep_exception:
            record.exc_info = told_info
    return record


def guard_error_texts(keep_exception: bool = False) -> None:
    """Called once by a host when its log handlers are in place. The guard is where every logger hands its records on,
    not on a handler: DBOS, LiteLLM and uvicorn log through handlers of their own. With `keep_exception` a record still
    has its exception, for the Mac's crash reports, which clean it their own way: every formatter must then write the
    record's `exc_text`, as logging's own does."""
    if LOG_USER_CONTENT:
        for handler in logging.getLogger().handlers:
            # The library's formatter leaves the texts out unless it is told to keep them.
            handler.formatter.error_text = True
        return
    handle = logging.Logger.handle

    def guarded(self, record):
        try:
            record = without_error_texts(record, keep_exception)
        except Exception as e:  # a log call never fails its caller
            record.msg, record.args, record.exc_info = f"a line the guard could not read ({type(e).__name__})", (), None
        handle(self, record)

    logging.Logger.handle = guarded

    # What Python writes to stderr itself: a line its handler can't write, with the exception being handled, warnings, and what nobody caught.
    logging.raiseExceptions = False
    logger = logging.getLogger("engine")
    # A warning's text quotes values too, as pydantic's does of a field that doesn't fit: only its kind and its place are told.
    warnings.showwarning = lambda message, category, filename, lineno, file=None, line=None: logger.warning(
        "%s at %s:%d", category.__name__, filename, lineno)
    sys.excepthook = lambda kind, error, frames: logger.critical("uncaught", exc_info=(kind, error, frames))
    # A thread that leaves with SystemExit hasn't failed: Python's own hook says nothing of it either.
    threading.excepthook = lambda args: args.exc_type is SystemExit or logger.error(
        "a thread failed", exc_info=(args.exc_type, args.exc_value, args.exc_traceback))
    sys.unraisablehook = lambda args: logger.error("a failure nobody could catch", exc_info=(args.exc_type, args.exc_value, args.exc_traceback))
