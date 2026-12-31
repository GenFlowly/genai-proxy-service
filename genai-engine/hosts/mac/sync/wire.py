"""The proxy's routes the sync uses, reached through the app (UA-829): the
sidecar's sandbox lets it connect to the host socket and nowhere else, so each
call goes there as `/cloud/<path>`. The app sends on the calls it knows
(desktop-app/src/engine/cloud.ts has the list) to our API's address, with the
account's token and the desktop marker; the sidecar names no host and holds no
token. A server the app can't reach is raised as Unreachable. `GET /health` is
the reachability probe.
"""
import json
from dataclasses import dataclass
from typing import Optional

import httpx

import ports
from hosts.mac import hostclient
from hosts.mac.clock import AHEAD_HEADER
from hosts.mac.config import env_float, env_int

CLOUD = "/cloud"
# The app's code for our API not answering it.
CLOUD_UNREACHABLE = "CLOUD_UNREACHABLE"
SYNC_PATH = "/api/v1/sync/build"
PROBE_PATH = "/health"
SPACES = "build,chat"
# The kinds beyond the rows a pull asks for: the memory operations (UA-632). Usage only goes up.
KINDS = "memoryOps"
MAX_ROWS_PER_TABLE = env_int("ENGINE_SYNC_MAX_ROWS_PER_TABLE", 500)
MAX_PUSH_BYTES = env_int("ENGINE_SYNC_MAX_PUSH_BYTES", 5 * 1024 * 1024)
MIN_PUSH_BYTES = env_int("ENGINE_SYNC_MIN_PUSH_BYTES", 64 * 1024)
MAX_PULL_LIMIT = env_int("ENGINE_SYNC_PULL_LIMIT", 200)
# Past the longest the app lets a call take (desktop-app/src/engine/cloud.ts CALL_TOTAL_MS): the app sees whether an
# answer still arrives, and ends a call that stands still.
TIMEOUT_S = env_float("ENGINE_SYNC_TIMEOUT_S", 960.0)
PROBE_TIMEOUT_S = env_float("ENGINE_SYNC_PROBE_TIMEOUT_S", 10.0)


class Unreachable(Exception):
    """No answer from our API: the app has no connection to it, or the call timed out."""


@dataclass(frozen=True)
class Reply:
    status: int
    body: object

    @property
    def code(self) -> Optional[str]:
        code = self.body.get("code") if isinstance(self.body, dict) else None
        return code if isinstance(code, str) else None

    @property
    def params(self) -> dict:
        params = self.body.get("params") if isinstance(self.body, dict) else None
        return params if isinstance(params, dict) else {}


def _parse(text: str):
    try:
        return json.loads(text) if text else None
    except ValueError:
        return None


class Wire:
    def __init__(self, partition: str, *, timeout_s: float = TIMEOUT_S, probe_timeout_s: float = PROBE_TIMEOUT_S):
        self._partition = partition
        self._timeout = timeout_s
        self._probe_timeout = min(timeout_s, probe_timeout_s)

    async def push(self, body: dict) -> Reply:
        return await self._call("POST", SYNC_PATH, json.dumps(body, separators=(",", ":"), default=str))

    async def pull(self, since: Optional[str], limit: int = MAX_PULL_LIMIT, settings_hash: Optional[str] = None) -> Reply:
        # Both spaces: without `spaces` the server answers Build alone, as it does for older Macs.
        params = {"limit": str(min(limit, MAX_PULL_LIMIT)), "spaces": SPACES, "kinds": KINDS}
        if since:
            params["since"] = since
        if settings_hash:
            params["settingsHash"] = settings_hash
        return await self._call("GET", SYNC_PATH, params=params)

    async def probe(self) -> bool:
        """Whether our API answers at all: any reply short of a server error."""
        try:
            async with self.client(self._probe_timeout) as client:
                return (await client.get(CLOUD + PROBE_PATH)).status_code < 500
        except httpx.HTTPError:
            return False

    def client(self, timeout: float) -> httpx.AsyncClient:
        """The host socket for this account, for the calls here and a file's bytes (blobs.py)."""
        return hostclient.host().async_client(timeout=timeout, partition=self._partition)

    async def _call(self, method: str, path: str, content: Optional[str] = None, params: Optional[dict] = None) -> Reply:
        try:
            async with self.client(self._timeout) as client:
                response = await client.request(method, CLOUD + path, headers={"content-type": "application/json"},
                                                content=content, params=params)
        except httpx.TimeoutException as e:
            raise Unreachable("timed out") from e
        except httpx.HTTPError as e:
            raise Unreachable("no connection") from e
        if (ahead_ms := response.headers.get(AHEAD_HEADER)) is not None and (known := ports.installed("clock")) is not None:
            await known.heard(float(ahead_ms) / 1000)
        reply = Reply(response.status_code, _parse(response.text))
        if reply.code == CLOUD_UNREACHABLE:
            raise Unreachable("no connection")
        return reply
