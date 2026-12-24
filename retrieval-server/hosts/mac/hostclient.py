"""Requests to Electron's host socket, each signed with the launch token.

The only way out of the sidecar: vendor calls (/vendor/<v>/...), the coding
runner (/coding/...) and the MCP host (/mcp/...).
"""
import httpx

from hosts.mac import auth

BASE_URL = "http://engine-host"


class EngineAuth(httpx.Auth):
    def __init__(self, token: bytes):
        self._token = token

    def auth_flow(self, request):
        target = request.url.raw_path.decode("ascii")
        request.headers.update(auth.headers(self._token, request.method, target))
        yield request


_auth_classes: dict = {httpx: EngineAuth}


def _auth_for(module, token: bytes):
    """The token's auth for an httpx-shaped package (httpx, or httpx2 that the
    Anthropic SDK requires)."""
    cls = _auth_classes.get(module)
    if cls is None:
        cls = type("EngineAuth", (module.Auth,), {"__init__": EngineAuth.__init__, "auth_flow": EngineAuth.auth_flow})
        _auth_classes[module] = cls
    return cls(token)


class HostSocket:
    def __init__(self, socket_path: str, token: bytes):
        self.socket_path = socket_path
        self._token = token
        self._auth = EngineAuth(token)
        self._async: httpx.AsyncClient | None = None

    def async_client(self, *, timeout: float | None = 60.0, base_url: str = BASE_URL, module=httpx):
        return module.AsyncClient(transport=module.AsyncHTTPTransport(uds=self.socket_path), base_url=base_url,
                                  auth=_auth_for(module, self._token), timeout=timeout)

    def client(self, *, timeout: float | None = 60.0, base_url: str = BASE_URL, module=httpx):
        return module.Client(transport=module.HTTPTransport(uds=self.socket_path), base_url=base_url,
                             auth=_auth_for(module, self._token), timeout=timeout)

    def shared(self) -> httpx.AsyncClient:
        """One long-lived async client for the engine's own calls (coding, MCP)."""
        if self._async is None:
            self._async = self.async_client(timeout=httpx.Timeout(60.0, read=None))
        return self._async

    async def aclose(self) -> None:
        if self._async is not None:
            await self._async.aclose()
            self._async = None


_host: HostSocket | None = None


def install(host: HostSocket) -> None:
    global _host
    _host = host


def host() -> HostSocket:
    if _host is None:
        raise RuntimeError("the host socket is not set up")
    return _host
