"""The Mac host: the engine as a sidecar process of the Mac app.

`python -m hosts.mac` reads one JSON line of launch settings on stdin, opens
the one SQLite file, starts DBOS and LangGraph on it and serves the API on a
Unix socket. README.md in this folder is the contract with Electron.
"""
import os
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
BIND_ROOT = os.path.join(ROOT, "bind")


def engine_version() -> str:
    with open(os.path.join(ROOT, "VERSION")) as f:
        return f.read().strip()


def use_mac_bindings() -> None:
    """Put the engine and the Mac's durability binding on sys.path. Only a Mac
    host process calls this; the cloud's bindings must not be on its path."""
    import engine  # noqa: F401

    if BIND_ROOT not in sys.path:
        sys.path.insert(0, BIND_ROOT)
