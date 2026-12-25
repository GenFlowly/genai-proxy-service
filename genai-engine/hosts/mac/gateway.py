"""Vendor calls through Electron's gateway: /vendor/<vendor>/<vendor path> on
the host socket. The gateway injects the key and forwards to the vendor's
host; bodies and SSE pass through unchanged."""
from ports.gateway import is_vendor

from hosts.mac.hostclient import BASE_URL, HostSocket


class MacGateway:
    def __init__(self, host: HostSocket):
        self.host = host

    def base_url(self, vendor: str) -> str:
        if not is_vendor(vendor):
            raise ValueError(f"{vendor!r} is not a gateway vendor")
        return f"{BASE_URL}/vendor/{vendor}"

    def http_client(self, vendor, *, timeout=None, module=None):
        """An httpx client (or the module's, such as httpx2) whose transport is the host socket."""
        return self.host.client(timeout=timeout, base_url=self.base_url(vendor), **({"module": module} if module else {}))

    def async_http_client(self, vendor, *, timeout=None, module=None):
        return self.host.async_client(timeout=timeout, base_url=self.base_url(vendor),
                                      **({"module": module} if module else {}))

    def websocket_url(self, vendor, path):
        return f"ws://engine-host/vendor/{vendor}/{path.lstrip('/')}"
