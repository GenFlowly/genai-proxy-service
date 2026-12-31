"""Launch settings: one JSON line Electron writes to stdin, then closes.

{"token": "<base64 32 bytes>", "apiSocket": "<path>", "hostSocket": "<path>",
 "dataDir": "<path>", "modelsDir": "<path>", "engineVersion": "<version>",
 "crashReports": bool, "wokeFromSleep": bool, "downloadedModelsDir": "<path>"}
"""
import base64
import json
import os
from dataclasses import dataclass

MAX_SOCKET_PATH_BYTES = 103


class LaunchError(ValueError):
    pass


@dataclass(frozen=True)
class LaunchConfig:
    # The HMAC key: the token's base64 text as UTF-8 bytes, as Electron keys it.
    token: bytes
    api_socket: str
    host_socket: str
    data_dir: str
    models_dir: str
    engine_version: str
    # The person's "Send crash reports" setting at launch (crash_reports.py); off when absent.
    crash_reports: bool = False
    # This launch is the wake after a sleep that parked the sidecar mid-run (durability.note_sleep_pause).
    woke_from_sleep: bool = False
    # The models the person downloaded, beside the ones in models_dir.
    downloaded_models_dir: str | None = None

    def __repr__(self) -> str:
        return (f"LaunchConfig(api_socket={self.api_socket!r}, host_socket={self.host_socket!r}, "
                f"data_dir={self.data_dir!r}, models_dir={self.models_dir!r}, "
                f"engine_version={self.engine_version!r})")

    @property
    def db_path(self) -> str:
        return os.path.join(self.data_dir, "engine.sqlite")

    @property
    def blobs_dir(self) -> str:
        return os.path.join(self.data_dir, "blobs")


def parse(line: str, own_version: str) -> LaunchConfig:
    try:
        raw = json.loads(line)
    except (TypeError, ValueError) as e:
        raise LaunchError("the launch line is not JSON") from e
    if not isinstance(raw, dict):
        raise LaunchError("the launch line is not a JSON object")
    fields = ("token", "apiSocket", "hostSocket", "dataDir", "modelsDir", "engineVersion")
    missing = [f for f in fields if not isinstance(raw.get(f), str) or not raw.get(f)]
    if missing:
        raise LaunchError("missing launch field(s): " + ", ".join(missing))
    try:
        decoded = base64.b64decode(raw["token"], validate=True)
    except ValueError as e:
        raise LaunchError("the token is not base64") from e
    if len(decoded) != 32:
        raise LaunchError("the token is not 32 bytes")
    token = raw["token"].encode("utf-8")
    if raw["engineVersion"] != own_version:
        raise LaunchError(f"engine version {own_version} was launched as {raw['engineVersion']}")
    for name in ("apiSocket", "hostSocket"):
        path = raw[name]
        if not os.path.isabs(path):
            raise LaunchError(f"{name} is not an absolute path")
        if len(os.fsencode(path)) > MAX_SOCKET_PATH_BYTES:
            raise LaunchError(f"{name} is longer than {MAX_SOCKET_PATH_BYTES} bytes")
    for name in ("dataDir", "modelsDir"):
        if not os.path.isabs(raw[name]):
            raise LaunchError(f"{name} is not an absolute path")
    downloaded = raw.get("downloadedModelsDir")
    if downloaded is not None and not (isinstance(downloaded, str) and os.path.isabs(downloaded)):
        raise LaunchError("downloadedModelsDir is not an absolute path")
    return LaunchConfig(
        token=token, api_socket=raw["apiSocket"], host_socket=raw["hostSocket"],
        data_dir=raw["dataDir"], models_dir=raw["modelsDir"], engine_version=raw["engineVersion"],
        crash_reports=raw.get("crashReports") is True, woke_from_sleep=raw.get("wokeFromSleep") is True,
        downloaded_models_dir=downloaded,
    )


_current: LaunchConfig | None = None


def set_current(config: LaunchConfig) -> None:
    global _current
    _current = config


def current() -> LaunchConfig | None:
    return _current


def env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default
