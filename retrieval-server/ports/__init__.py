"""The engine's ports: the few places it touches the outside world.

Two kinds:

* Object ports (storage, blobs, vectors, credentials, gateway, mcp, sync): a
  Protocol in ports/<name>.py. A host installs an implementation at startup
  with `ports.install(name, impl)`; the engine asks `ports.installed(name)` at
  the seam. Nothing installed means the cloud path, which is the engine's
  existing code (DynamoDB, S3, Zilliz, KMS, direct vendor HTTPS) unchanged.
  ports/cloud/ wraps that path as explicit implementations for new code that
  takes a port as an argument.

* Binding modules (durability, coding): the engine imports them by name
  (`durable_runtime`, `run_events`, `run_cleanup`, `coding_jobs`), and each
  host puts its own on sys.path: hosts/cloud (Postgres, HTTP runner) or
  hosts/mac/bind (SQLite, Electron over the host socket). ports/durability.py
  and ports/coding.py list the names each binding must provide.
"""
import threading

class NotWired(RuntimeError):
    """A cloud-only path reached on a host that leaves its libraries out (the
    Mac's knowledge search and memory recall until phase 3)."""

    code = "ENGINE_NOT_WIRED"

    def __init__(self, feature: str):
        super().__init__(f"{feature} isn't wired on this host yet ({self.code})")
        self.feature = feature


NAMES = ("storage", "blobs", "vectors", "credentials", "gateway", "mcp", "sync")

_lock = threading.Lock()
_installed: dict[str, object] = {}


def install(name: str, impl) -> None:
    if name not in NAMES:
        raise ValueError(f"unknown port {name!r}")
    with _lock:
        _installed[name] = impl


def uninstall(name: str) -> None:
    with _lock:
        _installed.pop(name, None)


def installed(name: str):
    """The host's implementation of a port, or None on the cloud path."""
    return _installed.get(name)


def reset() -> None:
    with _lock:
        _installed.clear()
