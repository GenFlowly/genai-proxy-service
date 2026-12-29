"""How a vendor adapter's HTTP call leaves the process.

An adapter names the vendor and a vendor-relative path; it never builds a URL.
The transport decides where that goes: straight to the vendor's own host over
verified TLS (core.net.safe_client.DirectTransport), or to the host's gateway
(the Mac, whose sidecar has no network and no key).
"""
import json as _json
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional, Protocol


@dataclass(frozen=True)
class HttpResponse:
    """The body and the headers are not in the repr: an error answer can quote
    the request, its texts and its key."""
    status: int
    content: bytes = field(default=b"", repr=False)
    headers: Mapping[str, str] = field(default_factory=dict, repr=False)

    @property
    def text(self) -> str:
        return self.content.decode("utf-8", "replace")

    def json(self) -> Any:
        return _json.loads(self.content)

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300


class Transport(Protocol):
    def request(self, vendor: str, method: str, path: str, *, headers: Optional[Mapping[str, str]] = None,
                json: Any = None, files: Optional[Mapping[str, tuple]] = None,
                data: Optional[Mapping[str, str]] = None, timeout: float = 60.0) -> HttpResponse:
        """One request to `path` (starting with "/") at the vendor. Never
        follows a redirect; a non-2xx status is returned, not raised."""
