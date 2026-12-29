"""The connections under core.net.safe_client.DirectTransport, on httpcore.

A vendor's server sends more than the body DirectTransport reads: interim
responses, headers, the framing of a chunked body, trailers. httpcore bounds
each wait for them, never their number or their sum, so a server that sends one
byte now and then is waited for without end. Here every read from the socket
spends the request's Budget: its time, and its bytes. Sending spends the time.

httpx and httpcore are imported when this module is, and it is imported with
the first request.
"""
import ssl
from contextlib import contextmanager
from typing import Iterator, Optional

import certifi
import httpcore
import httpx

MAX_CONNECTIONS = 100
MAX_IDLE_CONNECTIONS = 20
IDLE_SECONDS = 5.0
WRITE_BYTES = 64 * 1024

_FAILURES = (httpcore.TimeoutException, httpcore.NetworkError, httpcore.ProtocolError, httpcore.UnsupportedProtocol)


def tls_context() -> ssl.SSLContext:
    """Verified TLS against certifi's authorities. Not made by
    ssl.create_default_context, which writes every connection's secrets to the
    file that SSLKEYLOGFILE names: whoever holds that file can read the keys
    and the texts out of recorded traffic."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=certifi.where())
    return context


class _Stream(httpcore.NetworkStream):
    def __init__(self, inner: httpcore.NetworkStream, budget):
        self._inner = inner
        self._budget = budget

    def read(self, max_bytes: int, timeout: Optional[float] = None) -> bytes:
        data = self._inner.read(max_bytes, self._budget.wait(timeout))
        self._budget.received(len(data))
        return data

    def write(self, buffer: bytes, timeout: Optional[float] = None) -> None:
        # In pieces: a wait is for each part of one that the server takes, however few bytes it takes at a time.
        for start in range(0, len(buffer), WRITE_BYTES):
            self._inner.write(buffer[start:start + WRITE_BYTES], self._budget.wait(timeout))

    def close(self) -> None:
        self._inner.close()

    def start_tls(self, ssl_context: ssl.SSLContext, server_hostname: Optional[str] = None,
                  timeout: Optional[float] = None) -> httpcore.NetworkStream:
        return _Stream(self._inner.start_tls(ssl_context, server_hostname, self._budget.wait(timeout)), self._budget)

    def get_extra_info(self, info: str):
        return self._inner.get_extra_info(info)


class _Backend(httpcore.NetworkBackend):
    def __init__(self, inner: httpcore.NetworkBackend, budget):
        self._inner = inner
        self._budget = budget

    def connect_tcp(self, host: str, port: int, timeout: Optional[float] = None, local_address: Optional[str] = None,
                    socket_options=None) -> httpcore.NetworkStream:
        return _Stream(self._inner.connect_tcp(host, port, self._budget.wait(timeout), local_address, socket_options),
                       self._budget)


@contextmanager
def _httpx_errors():
    try:
        yield
    except _FAILURES as e:
        raise getattr(httpx, type(e).__name__, httpx.TransportError)("") from None


class _Body(httpx.SyncByteStream):
    def __init__(self, stream):
        self._stream = stream

    def __iter__(self) -> Iterator[bytes]:
        with _httpx_errors():
            yield from self._stream

    def close(self) -> None:
        self._stream.close()


class Wire(httpx.BaseTransport):
    """httpx's transport over connections that spend `budget`
    (safe_client.Budget). HTTP/1.1 only, straight to the host of the URL."""

    def __init__(self, budget, backend: Optional[httpcore.NetworkBackend] = None):
        self._pool = httpcore.ConnectionPool(
            ssl_context=tls_context(), max_connections=MAX_CONNECTIONS, max_keepalive_connections=MAX_IDLE_CONNECTIONS,
            keepalive_expiry=IDLE_SECONDS, network_backend=_Backend(backend or httpcore.SyncBackend(), budget))

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        with _httpx_errors():
            response = self._pool.handle_request(httpcore.Request(
                method=request.method, headers=request.headers.raw, content=request.stream, extensions=request.extensions,
                url=httpcore.URL(scheme=url.raw_scheme, host=url.raw_host, port=url.port, target=url.raw_path)))
        return httpx.Response(response.status, headers=response.headers, stream=_Body(response.stream),
                              extensions=response.extensions)

    def close(self) -> None:
        self._pool.close()
