"""Crash and error reports from the sidecar (I-9 rule 43, UA-627).

The sidecar has no network of its own, so sentry-sdk runs without a DSN and
hands each envelope to Electron on the host socket (POST /host/crash-report).
Electron scrubs it again and sends it on only while the person's "Send crash
reports" setting is on; that answers a change at once. The launch line's
`crashReports` says whether the SDK starts at all, which a change reaches at
the next launch.

Only errors: uncaught exceptions and ERROR log records, no performance data,
sessions or breadcrumb contents. Every event leaves here scrubbed (`scrub`):
no request, user, host name, extras or local variables; an exception's text
only when it is one of our coded messages; file paths relative to the engine;
every string through the same redaction as logs and stored errors.
"""
import logging
import os
import sys

logger = logging.getLogger(__name__)

ROUTE = "/host/crash-report"
CONTENT_TYPE = "application/x-sentry-envelope"
_KEPT_CONTEXTS = ("os", "runtime")
_KEPT_FRAME_KEYS = ("filename", "module", "function", "lineno", "colno", "in_app")


def start(launch, host, version: str) -> bool:
    if not launch.crash_reports:
        return False
    import sentry_sdk
    from sentry_sdk.integrations.atexit import AtexitIntegration
    from sentry_sdk.integrations.dedupe import DedupeIntegration
    from sentry_sdk.integrations.excepthook import ExcepthookIntegration
    from sentry_sdk.integrations.logging import LoggingIntegration
    from sentry_sdk.integrations.threading import ThreadingIntegration

    sentry_sdk.init(
        transport=HostTransport(host),
        release=f"engine@{version}",
        environment=os.environ.get("APP_ENV", "mac"),
        send_default_pii=False,
        include_local_variables=False,
        include_source_context=False,
        max_breadcrumbs=20,
        traces_sample_rate=None,
        auto_session_tracking=False,
        send_client_reports=False,
        default_integrations=False,
        auto_enabling_integrations=False,
        integrations=[
            LoggingIntegration(level=None, event_level=logging.ERROR),
            ExcepthookIntegration(always_run=True),
            ThreadingIntegration(),
            DedupeIntegration(),
            AtexitIntegration(callback=lambda pending, timeout: None),
        ],
        before_send=lambda event, hint: scrub(event, hint, version),
        before_breadcrumb=lambda crumb, hint: None,
    )
    return True


def flush(timeout: float = 2.0) -> None:
    try:
        import sentry_sdk

        sentry_sdk.flush(timeout=timeout)
    except Exception:
        pass


def _roots() -> list[tuple[str, str]]:
    """(prefix, replacement), longest first: site-packages, the engine's root, the home folder."""
    from hosts.mac import ROOT

    engine_root = os.path.dirname(os.path.dirname(ROOT))
    out = [(os.path.join(engine_root, ""), "")]
    for path in sys.path:
        if path.endswith("site-packages"):
            out.append((os.path.join(path, ""), ""))
    home = os.path.expanduser("~")
    if home and home != "/":
        out.append((os.path.join(home, ""), "~/"))
    return sorted(out, key=lambda pair: len(pair[0]), reverse=True)


def relative(path, roots=None):
    if not isinstance(path, str):
        return path
    for prefix, replacement in roots or _roots():
        path = path.replace(prefix, replacement)
    return path


# Fields the SDK writes itself (ids, times, names of code); redacted as log
# lines are, not as free text, so they stay what Sentry expects.
_STRUCTURAL = frozenset({"event_id", "timestamp", "start_timestamp", "release", "environment", "platform", "level",
                         "type", "logger", "module", "function", "filename", "in_app", "lineno", "colno", "handled"})


def _clean(value, roots, key=None):
    from encoding_library.observability import redact

    if isinstance(value, str):
        if key in _STRUCTURAL:
            return redact(relative(value, roots)) or ""
        return redact(relative(value, roots), strict=True, max_length=500) or ""
    if isinstance(value, dict):
        return {k: _clean(v, roots, k) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_clean(v, roots, key) for v in value]
    return value


def _coded(exc) -> str | None:
    code = getattr(exc, "code", None)
    from graph_tools.messages import CodedMessage

    return code if isinstance(exc, CodedMessage) and isinstance(code, str) else None


def scrub(event: dict, hint: dict | None, version: str) -> dict | None:
    if event.get("type") not in (None, "error", "default"):
        return None
    hint = hint or {}
    roots = _roots()
    for key in ("request", "user", "server_name", "extra", "modules", "breadcrumbs", "spans", "threads",
                "debug_meta", "sdk"):
        event.pop(key, None)
    event["contexts"] = {k: v for k, v in (event.get("contexts") or {}).items() if k in _KEPT_CONTEXTS}
    event["tags"] = {"component": "sidecar", "engine": version}

    exc_info = hint.get("exc_info")
    raised = exc_info[1] if exc_info and len(exc_info) > 1 else None
    for entry in (event.get("exception") or {}).get("values") or []:
        entry["value"] = _coded(raised) or ""
        mechanism = entry.get("mechanism")
        entry["mechanism"] = ({k: mechanism[k] for k in ("type", "handled") if k in mechanism}
                              if isinstance(mechanism, dict) else {"type": "generic"})
        frames = (entry.get("stacktrace") or {}).get("frames") or []
        entry["stacktrace"] = {"frames": [{k: f[k] for k in _KEPT_FRAME_KEYS if k in f} for f in frames]}

    log = event.get("logentry")
    if isinstance(log, dict):
        event["logentry"] = {"message": log.get("message") or ""}
    event.pop("message", None)
    return _clean(event, roots)


class HostTransport:
    """Hands each envelope to Electron over the host socket, off the caller's thread."""

    def __new__(cls, host):
        from sentry_sdk.transport import Transport
        from sentry_sdk.worker import BackgroundWorker

        class _HostTransport(Transport):
            def __init__(self):
                super().__init__(None)
                self._worker = BackgroundWorker(queue_size=30)

            def capture_envelope(self, envelope):
                items = [item for item in envelope.items if item.type == "event"]
                if not items:
                    return
                envelope.items[:] = items
                body = envelope.serialize()
                self._worker.submit(lambda: _post(host, body))

            def flush(self, timeout, callback=None):
                self._worker.flush(timeout, callback)

            def kill(self):
                self._worker.kill()

        return _HostTransport()


def _post(host, body: bytes) -> None:
    from ports import partition

    try:
        with host.client(timeout=5.0, partition=partition.current() or "local") as client:
            client.post(ROUTE, content=body, headers={"content-type": CONTENT_TYPE})
    except Exception:
        pass
