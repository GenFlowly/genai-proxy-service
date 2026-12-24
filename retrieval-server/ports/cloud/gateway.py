"""No gateway in the cloud: every vendor SDK calls its vendor directly."""
import httpx


class DirectGateway:
    def base_url(self, vendor):
        return None

    def http_client(self, vendor, *, timeout=None, module=None):
        return (module or httpx).Client(timeout=timeout)

    def async_http_client(self, vendor, *, timeout=None, module=None):
        return (module or httpx).AsyncClient(timeout=timeout)

    def websocket_url(self, vendor, path):
        return None
