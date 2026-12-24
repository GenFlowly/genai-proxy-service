"""`python -m hosts.mac`: the engine sidecar.

Reads the launch line from stdin (config.py), refuses a version it isn't,
takes the single-instance lock, installs the Mac's ports, constructs DBOS on
the one SQLite file and serves the API on its Unix socket (0600). Exit codes:
64 bad launch line, 65 version mismatch, 75 another sidecar holds the data
folder, 70 boot failed.
"""
import fcntl
import logging
import os
import socket
import stat
import sys

EXIT_BAD_LAUNCH = 64
EXIT_VERSION = 65
EXIT_LOCKED = 75
TEN_YEARS_SEC = 10 * 365 * 24 * 3600


def _fail(code: int, text: str):
    sys.stderr.write(f"engine: {text}\n")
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

    os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
    os.environ.setdefault("RUN_RESUME_TIMEOUT_SEC", str(TEN_YEARS_SEC))
    os.environ.setdefault("APP_ENV", "mac")
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s", stream=sys.stderr)
    lock_fd = _lock(launch.data_dir)
    config.set_current(launch)

    from hosts.mac import bootstrap

    app, boot, shutdown = bootstrap.prepare(launch, own)
    sock = _listen(launch.api_socket)

    import uvicorn

    uvicorn.run(app, fd=sock.fileno(), loop="uvloop", http="httptools", lifespan="on",
                log_level=os.environ.get("LOG_LEVEL", "info").lower(), access_log=False,
                timeout_graceful_shutdown=10)
    os.close(lock_fd)


if __name__ == "__main__":
    main()
