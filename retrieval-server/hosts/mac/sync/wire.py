"""HTTP to the proxy's sync route, as the TypeScript SyncClient made it: the
account's bearer and the desktop marker on every call, JSON in and out, no
redirect ever followed (the token goes to our API origin and nowhere else), a
server that can't be reached raised as Unreachable. `GET /health` without a
token is the reachability probe.

The bearer is Electron's: a SessionProvider lends it per call (session.py is
the real one; tests use a fake).
"""
import json
from dataclasses import dataclass
from typing import Optional, Protocol

import httpx

from hosts.mac.config import env_float, env_int

SYNC_PATH = "/api/v1/sync/build"
PROBE_PATH = "/health"
SPACES = "build,chat"
# The kinds beyond the rows a pull asks for: the memory operations (UA-632). Usage only goes up.
KINDS = "memoryOps"
MAX_ROWS_PER_TABLE = env_int("ENGINE_SYNC_MAX_ROWS_PER_TABLE", 500)
MAX_PUSH_BYTES = env_int("ENGINE_SYNC_MAX_PUSH_BYTES", 5 * 1024 * 1024)
MIN_PUSH_BYTES = env_int("ENGINE_SYNC_MIN_PUSH_BYTES", 64 * 1024)
MAX_PULL_LIMIT = env_int("ENGINE_SYNC_PULL_LIMIT", 200)
TIMEOUT_S = env_float("ENGINE_SYNC_TIMEOUT_S", 60.0)
PROBE_TIMEOUT_S = env_float("ENGINE_SYNC_PROBE_TIMEOUT_S", 10.0)


@dataclass(frozen=True)
class Session:
    token: str
    expires_at: Optional[str]
    user_agent: Optional[str]


class NoSession(Exception):
    """Electron holds no bearer for the partition (not signed in)."""


class SessionProvider(Protocol):
    async def session(self, partition: str) -> Session:
        """The account's bearer, refreshed by Electron when about to expire; NoSession without one."""

    async def token_rejected(self, partition: str) -> None:
        """Our API refused the token: Electron drops it and signs in again."""

    async def held_servers(self, partition: str, servers: list[dict]) -> list[str]:
        """Of `servers` ([{id, secretNames}]), the ids this Mac's vault holds every secret of."""


class Unreachable(Exception):
    """No answer from our API origin: no connection, or the call timed out."""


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


def user_agent_for(app_version: str, runner_id: str) -> str:
    """The desktop marker (desktop-app/src/main/userAgent.ts): the proxy's 426 gate reads the version from it."""
    return f"GenflowlyDesktop/{app_version} runner/{runner_id}"


def _parse(text: str):
    try:
        return json.loads(text) if text else None
    except ValueError:
        return None


class Wire:
    def __init__(self, base_url: str, session: SessionProvider, partition: str, user_agent: str, *,
                 timeout_s: float = TIMEOUT_S, probe_timeout_s: float = PROBE_TIMEOUT_S):
        self.base_url = base_url.rstrip("/")
        self._session = session
        self._partition = partition
        self._user_agent = user_agent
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
        """Whether our API origin answers at all: any reply short of a server error."""
        try:
            async with httpx.AsyncClient(timeout=self._probe_timeout, follow_redirects=False) as client:
                response = await client.get(self.base_url + PROBE_PATH, headers={"user-agent": self._user_agent})
            return response.status_code < 500
        except httpx.HTTPError:
            return False

    async def _call(self, method: str, path: str, content: Optional[str] = None, params: Optional[dict] = None) -> Reply:
        try:
            session = await self._session.session(self._partition)
        except NoSession:
            return Reply(401, None)
        headers = {"authorization": f"Bearer {session.token}", "content-type": "application/json",
                   "user-agent": session.user_agent or self._user_agent}
        try:
            async with httpx.AsyncClient(timeout=self._timeout, follow_redirects=False) as client:
                response = await client.request(method, self.base_url + path, headers=headers, content=content, params=params)
        except httpx.TimeoutException as e:
            raise Unreachable("timed out") from e
        except httpx.HTTPError as e:
            raise Unreachable("no connection") from e
        return Reply(response.status_code, _parse(response.text))
