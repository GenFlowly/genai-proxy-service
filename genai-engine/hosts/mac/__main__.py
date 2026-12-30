"""`python -m hosts.mac`: the engine sidecar.

Reads the launch line from stdin (config.py), refuses a version it isn't,
takes the single-instance lock, installs the Mac's ports, constructs DBOS on
the one SQLite file and serves the API on its Unix socket (0600). Exit codes:
64 bad launch line, 65 version mismatch, 66 engine.sqlite is from a newer
engine, 75 another sidecar holds the data folder, 71 the data of an account that
was removed can't be deleted (removals.py), 70 startup failed.
"""
import fcntl
import logging
import os
import socket
import stat
import sys

EXIT_BAD_LAUNCH = 64
EXIT_VERSION = 65
EXIT_SCHEMA_TOO_NEW = 66
EXIT_STARTUP = 70
EXIT_REMOVAL = 71
EXIT_LOCKED = 75
TEN_YEARS_SEC = 10 * 365 * 24 * 3600
# What each line of the log starts with on stderr: such a line has no exception's text. Electron keeps no other line,
# as a library that prints writes past the guard (desktop-app/src/engine/contract.ts has the same mark).
LOG_MARK = "\x1f"


def _fail(code: int, text: str):
    """Ends the process with one of our own sentences, never an exception's of somebody else."""
    sys.stderr.write(f"\n{LOG_MARK}engine: {text}\n")
    sys.stderr.flush()
    raise SystemExit(code)


def _lock(data_dir: str):
    os.makedirs(data_dir, mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(data_dir, "engine.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        _fail(EXIT_LOCKED, "another engine is running on this data folder")
    return fd


def _listen(path: str) -> socket.socket:
    try:
        if stat.S_ISSOCK(os.lstat(path).st_mode):
            os.unlink(path)
    except FileNotFoundError:
        pass
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old = os.umask(0o177)
    try:
        sock.bind(path)
    finally:
        os.umask(old)
    os.chmod(path, 0o600)
    sock.listen(128)
    return sock


def _log_to_stderr() -> None:
    """Electron keeps stderr in engine.log, and people send us that: no line has an exception's text."""
    import engine  # noqa: F401
    from content_logging import LOG_USER_CONTENT, guard_error_texts

    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s", stream=sys.stderr)
    guard_error_texts(keep_exception=True)
    if LOG_USER_CONTENT:
        return
    # On the class: DBOS, LiteLLM and uvicorn bring stream handlers of their own.
    write_line = logging.StreamHandler.format
    logging.StreamHandler.format = lambda self, record: LOG_MARK + write_line(self, record).replace("\n", f"\n{LOG_MARK}")


def main() -> None:
    os.umask(0o077)
    from hosts.mac import config, engine_version

    line = sys.stdin.readline()
    try:
        sys.stdin.close()
    except Exception:
        pass
    own = engine_version()
    try:
        launch = config.parse(line, own)
    except config.LaunchError as e:
        _fail(EXIT_VERSION if "was launched as" in str(e) else EXIT_BAD_LAUNCH, str(e))

    tmp = os.path.join(launch.data_dir, "tmp")
    os.makedirs(tmp, mode=0o700, exist_ok=True)
    os.environ["TMPDIR"] = os.environ.get("TMPDIR") or tmp
    import tempfile

    tempfile.tempdir = None
    os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
    os.environ.setdefault("RUN_RESUME_TIMEOUT_SEC", str(TEN_YEARS_SEC))
    os.environ.setdefault("APP_ENV", "mac")
    _log_to_stderr()
    try:
        lock_fd = _lock(launch.data_dir)
    except OSError as e:
        _fail(EXIT_STARTUP, f"the data folder can't be locked ({type(e).__name__})")
    config.set_current(launch)

    from hosts.mac import bootstrap
    from hosts.mac.db import SchemaTooNew
    from hosts.mac.removals import RemovalFailed

    try:
        app, boot, shutdown = bootstrap.prepare(launch, own)
    except SchemaTooNew as e:
        _fail(EXIT_SCHEMA_TOO_NEW, str(e))
    except RemovalFailed as e:
        logging.getLogger("engine").exception("startup failed")
        _fail(EXIT_REMOVAL, str(e))
    except Exception as e:
        logging.getLogger("engine").exception("startup failed")
        _fail(EXIT_STARTUP, f"startup failed ({type(e).__name__})")
    try:
        sock = _listen(launch.api_socket)
    except OSError as e:
        _fail(EXIT_STARTUP, f"the API socket can't be opened ({type(e).__name__}: {e.strerror})")

    import uvicorn

    uvicorn.run(app, fd=sock.fileno(), loop="uvloop", http="httptools", lifespan="on",
                log_level=os.environ.get("LOG_LEVEL", "info").lower(), access_log=False,
                timeout_graceful_shutdown=10)
    os.close(lock_fd)


if __name__ == "__main__":
    main()
