"""Requests to Electron's host socket, each signed with the launch token and
the partition it is made for (auth contract v2, auth.py).

The only way out of the sidecar: vendor calls (/vendor/<v>/...), our API and
the bucket (/cloud/...), the coding runner (/coding/...), the MCP host
(/mcp/...) and the connector gateway (/connector/..., /connector-draft/...).
The partition is the context's (ports.partition: the run's own account); a
call without one is refused here rather than sent on someone's key.
"""
from dataclasses import dataclass, field

import httpx

from hosts.mac import auth
from ports import partition as engine_partition

BASE_URL = "http://engine-host"


# What a call on the host socket ends with, for whoever may not import the client's package: no answer came, or one that isn't a success.
NoAnswer = httpx.TransportError
Refused = httpx.HTTPStatusError


class NoPartition(RuntimeError):
    """A host call outside any account's context."""


@dataclass(frozen=True)
class Route:
    """A client's requests to exactly `url` go to `target` on the host socket instead, with only those of their
    headers that `headers` names (lower case) and `extra`. A request to anything else is refused before it is sent."""

    url: str
    target: str
    headers: frozenset = frozenset()
    extra: dict = field(default_factory=dict)


class EngineAuth(httpx.Auth):
    def __init__(self, token: bytes, partition: str | None = None, *, required: bool = True, route: Route | None = None):
        self._token = token
        self._partition = partition
        self._required = required
        self._route = route
        # A routed request is made anew, body and all.
        self.requires_request_body = route is not None

    def auth_flow(self, request):
        if self._route is not None:
            request = self._routed(request)
        target = request.url.raw_path.decode("ascii")
        account = self._partition or engine_partition.current()
        if self._required and not account:
            raise NoPartition(f"{request.method} {request.url.path} has no partition")
        request.headers.update(auth.headers(self._token, request.method, target, account))
        yield request

    def _routed(self, request):
        from graph_tools.providers.safe_client import UnsafeRequestError

        if request.url != type(request.url)(self._route.url):
            raise UnsafeRequestError("UNSAFE_REQUEST_HOST_NOT_PUBLIC", host=request.url.host)
        headers = {name: value for name, value in request.headers.items() if name.lower() in self._route.headers}
        return type(request)(request.method, BASE_URL + self._route.target, headers={**headers, **self._route.extra},
                             content=request.content, extensions=request.extensions)


_auth_classes: dict = {httpx: EngineAuth}


def _auth_for(module, token: bytes, partition: str | None = None, route: Route | None = None):
    """The token's auth for an httpx-shaped package (httpx, or httpx2 that the
    Anthropic and MCP SDKs require)."""
    cls = _auth_classes.get(module)
    if cls is None:
        cls = type("EngineAuth", (EngineAuth, module.Auth), {})
        _auth_classes[module] = cls
    return cls(token, partition, route=route)


class HostSocket:
    def __init__(self, socket_path: str, token: bytes):
        self.socket_path = socket_path
        self._token = token
        self._async: httpx.AsyncClient | None = None

    def async_client(self, *, timeout=60.0, base_url: str = BASE_URL, module=httpx,
                     partition: str | None = None, route: Route | None = None):
        """Calls signed for `partition`, or for the context's when it is None; with `route`, only those it allows."""
        return module.AsyncClient(transport=module.AsyncHTTPTransport(uds=self.socket_path), base_url=base_url,
                                  auth=_auth_for(module, self._token, partition, route), timeout=timeout)

    def routed_client(self, route: Route, *, timeout, partition: str | None):
        """The MCP SDK's client (httpx2) for one session to `route.url`, whose every request goes to `route.target`
        on the host socket. It follows no redirect."""
        import httpx2

        return self.async_client(timeout=timeout, module=httpx2, partition=partition, route=route)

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


# What a client of the host socket raises when a call got no answer.
NOT_REACHED = httpx.HTTPError
_host: HostSocket | None = None


def install(host: HostSocket) -> None:
    global _host
    _host = host


def host() -> HostSocket:
    if _host is None:
        raise RuntimeError("the host socket is not set up")
    return _host
