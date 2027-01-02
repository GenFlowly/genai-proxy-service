"""The connector net on the Mac (ports/connector_net.py): a connector's call, an MCP discovery and
a spec fetch go to Electron's connector gateway on the host socket, never to the network.

The gateway takes the destination, the headers and the key from the saved connector (or the draft
the page started) and from its vault; the sidecar names only the connector, the operation or the
draft. Where a key goes it sends the marker of each of the key's values (credentials.py), and the
gateway puts the value in place of a marker only where the saved template puts it. What comes back
has every key value replaced by its marker, which the engine redacts as the cloud does.

Routes (README "Connector gateway"): POST {base}/check, POST|GET|DELETE {base}/mcp,
<method> /connector/{id}/op/{operation}{path}?{query} and GET /connector-draft/{id}/spec, with
base /connector/{id} or /connector-draft/{id}. A refusal carries `x-engine-refused: <CODE>`: a
code of graph_tools.messages raises UnsafeRequestError, worded as the cloud's; any other, or no
answer, is a plain failure (ConnectorUnavailable). Within an MCP session a refusal is the SDK's to
see, as any answer that isn't a success: the call didn't go through, as in the cloud.
"""
import contextvars
import json
import logging
from typing import Optional
from urllib.parse import quote, urlsplit

from graph_tools.messages import ENGLISH
from graph_tools.providers.safe_client import HttpResponse, UnsafeRequestError
from hosts.mac import hostclient
from ports import partition as engine_partition
from ports.connector_net import Via

logger = logging.getLogger(__name__)

# The coding run's call ticket (route POST /engine/partitions/{id}/connectors/{id}/call), for every gateway request the call makes.
TICKET: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar("connector_ticket", default=None)

REFUSED_HEADER = "x-engine-refused"
TICKET_HEADER = "x-engine-ticket"
AGENT_HEADER = "x-engine-agent"
# The only headers of the MCP SDK's own that go to the gateway: those of the transport. The connector's are the gateway's to add.
MCP_HEADERS = frozenset({"accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"})
# (connect, read, write, pool) seconds. A check may wait for the person's answer to the Mac app's question, for as
# long as Electron keeps asking.
CHECK_TIMEOUT = (10.0, 600.0, 10.0, 10.0)


class ConnectorUnavailable(RuntimeError):
    """The gateway didn't make the call, for a reason the apps have no words of their own for."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _segment(value: str) -> str:
    return quote(value, safe="")


def _base(via: Optional[Via]) -> str:
    """The route of what `via` names. One that names nothing is refused: nothing goes to the network instead."""
    if via is not None and via.draft:
        return f"/connector-draft/{_segment(via.draft)}"
    if via is not None and via.connector_id:
        return f"/connector/{_segment(via.connector_id)}"
    raise UnsafeRequestError("UNSAFE_REQUEST_NO_HOST")


def checked_url(url: str):
    """The checks of safe_client.validated_destination that need no name lookup: an https URL with a host and no
    user name in it. Whether its address is public, or allowed though it isn't, is Electron's to say (UA-801)."""
    parts = urlsplit(url or "")
    if not parts.scheme:
        raise UnsafeRequestError("UNSAFE_REQUEST_NO_SCHEME")
    if parts.scheme != "https":
        raise UnsafeRequestError("UNSAFE_REQUEST_NOT_HTTPS", scheme=parts.scheme)
    try:
        parts.port
    except ValueError as e:
        raise UnsafeRequestError("UNSAFE_REQUEST_URL_NO_HOST") from e
    if not parts.hostname or "@" in parts.netloc:
        raise UnsafeRequestError("UNSAFE_REQUEST_URL_NO_HOST")
    return parts


def _ours(via: Optional[Via], ticket: Optional[str]) -> dict:
    headers = {}
    if ticket:
        headers[TICKET_HEADER] = ticket
    if via is not None and via.agent:
        headers[AGENT_HEADER] = quote(via.agent, safe="")
    return headers


def refusal(status: int, headers, body: bytes) -> Optional[Exception]:
    """What a gateway answer that isn't upstream's raises; None for upstream's own answer."""
    code = headers.get(REFUSED_HEADER)
    if not code:
        return None
    params = {}
    try:
        said = json.loads(body or b"{}")
        if isinstance(said, dict) and isinstance(said.get("params"), dict):
            params = {str(k): str(v) for k, v in said["params"].items() if k != "code"}
    except ValueError:
        pass
    if code in ENGLISH:
        return UnsafeRequestError(code, **params)
    logger.warning("The connector gateway refused a call (%s, %s)", status, code if code.isidentifier() else "unnamed")
    return ConnectorUnavailable(code)


async def _read(response, max_bytes: int) -> tuple[bytes, bool]:
    chunks: list[bytes] = []
    total = 0
    async for chunk in response.aiter_bytes():
        total += len(chunk)
        if total > max_bytes:
            chunks.append(chunk[: max_bytes - (total - len(chunk))])
            return b"".join(chunks), True
        chunks.append(chunk)
    return b"".join(chunks), False


def _text(response, body: bytes) -> str:
    encoding = response.encoding or "utf-8"
    try:
        return body.decode(encoding, errors="replace")
    except LookupError:
        return body.decode("utf-8", errors="replace")


class MacConnectorNet:
    def __init__(self, host: hostclient.HostSocket):
        self.host = host

    async def check(self, via: Optional[Via], url: str, *, customer_id: str) -> None:
        base = _base(via)
        checked_url(url)
        async with self.host.async_client(timeout=CHECK_TIMEOUT) as client:
            response = await client.post(f"{base}/check", headers=_ours(via, TICKET.get()))
        if response.status_code == 200:
            return
        raise refusal(response.status_code, response.headers, response.content) or ConnectorUnavailable("CONNECTOR_UNREACHABLE")

    def mcp_client(self, via: Optional[Via], url: str, headers: Optional[dict]):
        """`headers` are the connector's, rendered with markers: none of them goes. The gateway renders the saved ones."""
        from mcp.shared._httpx_utils import MCP_DEFAULT_SSE_READ_TIMEOUT, MCP_DEFAULT_TIMEOUT

        base = _base(via)
        checked_url(url)
        route = hostclient.Route(url, f"{base}/mcp", MCP_HEADERS, _ours(via, TICKET.get()))
        timeout = (MCP_DEFAULT_TIMEOUT, MCP_DEFAULT_SSE_READ_TIMEOUT, MCP_DEFAULT_TIMEOUT, MCP_DEFAULT_TIMEOUT)
        return self.host.routed_client(route, timeout=timeout, partition=engine_partition.current())

    async def request(self, via: Optional[Via], method: str, url: str, *, headers: dict, json_body,
                      form_body: Optional[dict], timeout: float, max_bytes: int) -> HttpResponse:
        base = _base(via)
        if via.draft or not via.operation:
            raise UnsafeRequestError("UNSAFE_REQUEST_NO_HOST")
        parts = checked_url(url)
        target = f"{base}/op/{_segment(via.operation)}{parts.path or '/'}" + (f"?{parts.query}" if parts.query else "")
        kwargs = {}
        if json_body is not None:
            kwargs["json"] = json_body
        elif form_body is not None:
            kwargs["data"] = form_body
        async with self.host.async_client(timeout=timeout) as client:
            async with client.stream(method, target, headers={**headers, **_ours(via, TICKET.get())}, **kwargs) as response:
                body, truncated = await _read(response, max_bytes)
        refused = refusal(response.status_code, response.headers, body)
        if refused is not None:
            raise refused
        return HttpResponse(status_code=response.status_code, headers=dict(response.headers),
                            text=_text(response, body), truncated=truncated)

    async def fetch_spec(self, via: Optional[Via], url: str, *, max_bytes: int, timeout: float) -> HttpResponse:
        if via is None or not via.draft:
            raise UnsafeRequestError("UNSAFE_REQUEST_NO_HOST")
        checked_url(url)
        async with self.host.async_client(timeout=timeout) as client:
            async with client.stream("GET", f"{_base(via)}/spec", headers=_ours(via, TICKET.get())) as response:
                body, truncated = await _read(response, max_bytes)
        refused = refusal(response.status_code, response.headers, body)
        if refused is not None:
            raise refused
        return HttpResponse(status_code=response.status_code, headers=dict(response.headers),
                            text=_text(response, body), truncated=truncated)
