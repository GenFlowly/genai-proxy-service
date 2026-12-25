"""Requests to Electron's host socket, each signed with the launch token and
the partition it is made for (auth contract v2, auth.py).

The only way out of the sidecar: vendor calls (/vendor/<v>/...), the coding
runner (/coding/...), the MCP host (/mcp/...) and the account's session
(/host/account, UA-630). The partition is the context's (ports.partition: the
run's own account); a call without one is refused here rather than sent on
someone's key.
"""
from dataclasses import dataclass

import httpx

from hosts.mac import auth
from ports import partition as engine_partition

BASE_URL = "http://engine-host"
ACCOUNT_PATH = "/host/account"
ACCOUNT_NOT_SIGNED_IN = "ACCOUNT_NOT_SIGNED_IN"


class NoPartition(RuntimeError):
    """A host call outside any account's context."""


class AccountRefused(RuntimeError):
    """Electron has no bearer for the partition: `code` is its answer
    (ACCOUNT_NOT_SIGNED_IN for This Mac, a cached or signed-out account;
    PARTITION_UNKNOWN for one this Mac doesn't have)."""

    def __init__(self, code: str, status: int):
        super().__init__(code)
        self.code = code
        self.status = status


@dataclass(frozen=True)
class AccountSession:
    """The account's access token for our API, held in memory only and never
    logged; `expires_at` in milliseconds since the epoch; `user_agent` the
    desktop marker the cloud's update gate reads."""

    token: str
    expires_at: int
    user_agent: str

    def __repr__(self) -> str:
        return f"AccountSession(expires_at={self.expires_at}, user_agent={self.user_agent!r})"


class EngineAuth(httpx.Auth):
    def __init__(self, token: bytes, partition: str | None = None, *, required: bool = True):
        self._token = token
        self._partition = partition
        self._required = required

    def auth_flow(self, request):
        target = request.url.raw_path.decode("ascii")
        account = self._partition or engine_partition.current()
        if self._required and not account:
            raise NoPartition(f"{request.method} {request.url.path} has no partition")
        request.headers.update(auth.headers(self._token, request.method, target, account))
        yield request


_auth_classes: dict = {httpx: EngineAuth}


def _auth_for(module, token: bytes, partition: str | None = None):
    """The token's auth for an httpx-shaped package (httpx, or httpx2 that the
    Anthropic SDK requires)."""
    cls = _auth_classes.get(module)
    if cls is None:
        cls = type("EngineAuth", (EngineAuth, module.Auth), {})
        _auth_classes[module] = cls
    return cls(token, partition)


class HostSocket:
    def __init__(self, socket_path: str, token: bytes):
        self.socket_path = socket_path
        self._token = token
        self._async: httpx.AsyncClient | None = None

    def async_client(self, *, timeout: float | None = 60.0, base_url: str = BASE_URL, module=httpx,
                     partition: str | None = None):
        """Calls signed for `partition`, or for the context's when it is None."""
        return module.AsyncClient(transport=module.AsyncHTTPTransport(uds=self.socket_path), base_url=base_url,
                                  auth=_auth_for(module, self._token, partition), timeout=timeout)

    def client(self, *, timeout: float | None = 60.0, base_url: str = BASE_URL, module=httpx,
               partition: str | None = None):
        return module.Client(transport=module.HTTPTransport(uds=self.socket_path), base_url=base_url,
                             auth=_auth_for(module, self._token, partition), timeout=timeout)

    def signed(self, method: str, target: str, partition: str) -> dict:
        """The auth headers of one request to the host socket, for a client
        that isn't httpx (the sideband's WebSocket)."""
        return auth.headers(self._token, method, target, partition)

    def shared(self) -> httpx.AsyncClient:
        """One long-lived async client for the engine's own calls (coding, MCP)."""
        if self._async is None:
            self._async = self.async_client(timeout=httpx.Timeout(60.0, read=None))
        return self._async

    async def aclose(self) -> None:
        if self._async is not None:
            await self._async.aclose()
            self._async = None


def _session_of(response) -> AccountSession:
    try:
        body = response.json()
    except ValueError:
        body = None
    body = body if isinstance(body, dict) else {}
    if response.status_code != 200:
        raise AccountRefused(body.get("code") or f"HTTP_{response.status_code}", response.status_code)
    token, expires_at, user_agent = body.get("token"), body.get("expiresAt"), body.get("userAgent")
    if not isinstance(token, str) or not token or not isinstance(expires_at, int) or not isinstance(user_agent, str):
        raise AccountRefused("INVALID_BODY", response.status_code)
    return AccountSession(token, expires_at, user_agent)


def account_session(partition: str, *, timeout: float = 10.0) -> AccountSession:
    """The partition's session from Electron, fresh (it refreshes a token about
    to expire). Raises AccountRefused when there is none to be had."""
    with host().client(timeout=timeout, partition=partition) as client:
        return _session_of(client.get(ACCOUNT_PATH))


async def account_session_async(partition: str, *, timeout: float = 10.0) -> AccountSession:
    async with host().async_client(timeout=timeout, partition=partition) as client:
        return _session_of(await client.get(ACCOUNT_PATH))


_host: HostSocket | None = None


def install(host: HostSocket) -> None:
    global _host
    _host = host


def host() -> HostSocket:
    if _host is None:
        raise RuntimeError("the host socket is not set up")
    return _host
