"""Fails the tests when a statement that takes SQLite's write lock runs on an event loop's thread, in this process or in
a sidecar it starts (harness.Sidecar). Such a write waits for whoever has the file, and the loop answers nothing
meanwhile; when what has the file needs the loop to go on, for as long as SQLite waits. So a write is made in a thread
(hosts.mac.threads.in_thread). Reads may stay on the loop: in WAL mode they wait for no writer.

Every connection is watched, the libraries' too. Not a test's own writes, which it makes by plain calls: nothing waits
for its loop. A coroutine of the product is seen, awaited by a test too. What was seen ends the process with an error, as nothing says that the write itself failed the test.
This file is also run by itself, before the sidecar's code (run_sidecar)."""
import asyncio
import atexit
import inspect
import os
import re
import sqlite3
import sys
from pathlib import Path

HERE = str(Path(__file__).resolve().parent)
MARK = "LOOP WRITE "
# DBOS launches on the loop once, before the first run, and sets up its tables and rows then.
ALLOWED = (("durability.py", "startup"),)
_TAKES_THE_LOCK = re.compile(
    r"\s*(?:(?!SELECT\b|WITH\b|VALUES\b|EXPLAIN\b|PRAGMA\b|BEGIN\b|COMMIT\b|END\b|ROLLBACK\b|SAVEPOINT\b|RELEASE\b|ATTACH\b|DETACH\b|--)\w"
    r"|BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b|PRAGMA\s+(?:\w+\.)?(?:wal_checkpoint|optimize|user_version\s*=)"
    r"|WITH\b.*\b(?:INSERT|UPDATE|DELETE|REPLACE)\b)", re.I | re.S)

seen: list[str] = []


def _caller():
    """The frames between the statement and the loop it runs on, as `file:line function`; None when they aren't the product's."""
    said, frame, ours = [], sys._getframe(2), False
    while frame is not None:
        path, function = frame.f_code.co_filename, frame.f_code.co_name
        if function == "_run_once" and path.endswith("base_events.py"):
            break
        name = os.path.basename(path)
        if (name, function) in ALLOWED or path.startswith(HERE + os.sep) and not ours:
            return None
        if "site-packages" not in path and os.path.isabs(path) and "/asyncio/" not in path:
            said.append(f"{name}:{frame.f_lineno} {function}")
            ours = ours or bool(frame.f_code.co_flags & inspect.CO_COROUTINE)
        frame = frame.f_back
    return " < ".join(said[:8])


def _watch(report):
    def ran(sql: str) -> None:
        if asyncio._get_running_loop() is None or not _TAKES_THE_LOCK.match(sql):
            return
        if (caller := _caller()) is not None:
            report(f"{sql.split(None, 1)[0].upper()} by {caller}")

    return ran


def install(report) -> None:
    connect = sqlite3.dbapi2.connect

    def watched(*args, **kwargs):
        conn = connect(*args, **kwargs)
        conn.set_trace_callback(_watch(report))
        return conn

    sqlite3.connect = sqlite3.dbapi2.connect = watched


def _report(what: str) -> None:
    import offline

    seen.append(f"{offline._test()}: {what}")


def of_sidecar(log: str) -> None:
    """What a sidecar said of its own writes, in its log."""
    for line in log.splitlines():
        if line.startswith(MARK):
            _report(f"{line[len(MARK):]} (in the sidecar)")


def _fail() -> None:
    if seen:
        print("These tests write to the database on the event loop's thread (hosts/mac/tests/loop_writes.py):", *sorted(set(seen)), sep="\n  ",
              file=sys.stderr, flush=True)
        os._exit(1)


def watch_tests() -> None:
    install(_report)
    atexit.register(_fail)


def run_sidecar() -> None:
    """`python -m hosts.mac` with its writes watched; each is a line of its log."""
    import runpy

    install(lambda what: print(f"{MARK}{what}", file=sys.stderr, flush=True))
    sys.argv = ["hosts.mac"]
    runpy.run_module("hosts.mac", run_name="__main__", alter_sys=True)


# What `python -c` runs in place of `-m hosts.mac`: without the tests' package, which the sidecar doesn't have.
SIDECAR = f"import runpy; runpy.run_path({__file__!r})['run_sidecar']()"
