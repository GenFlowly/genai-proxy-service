"""encoding_library's way to a vendor from the sidecar, which has no network
and no key: Electron's gateway on the host socket."""
import json
from typing import Optional

from encoding_library.adapters.openai import OpenAIVendor
from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.net.transport import HttpResponse

ACCOUNT_VENDORS = (VoyageVendor.name, OpenAIVendor.name)
# The gateway's answers that say the vendor wasn't reached (desktop-app/src/engine/contract.ts, GATEWAY_CODES).
UNREACHABLE = ("VENDOR_UNREACHABLE", "VENDOR_TLS")
KEY_MISSING = "VENDOR_KEY_MISSING"


class GatewayTransport:
    """core.net.transport.Transport. The gateway adds the key of the partition
    a call names, and the library puts that partition where a key would be
    (hosts/mac/embedding.py, Models.target)."""

    def request(self, vendor, method, path, *, headers=None, json=None, files=None, data=None, timeout=60.0) -> HttpResponse:
        from hosts.mac import hostclient
        from hosts.mac.gateway import MacGateway

        given = dict(headers or {})
        partition = given.pop("Authorization", "").removeprefix("Bearer ")
        if not partition:
            raise EmbeddingError("key_missing", f"{vendor}: a call for no partition")
        host = hostclient.host()
        try:
            with host.client(timeout=timeout, base_url=MacGateway(host).base_url(vendor), partition=partition) as client:
                answer = client.request(method, path, headers=given, json=json, files=files, data=data)
        except hostclient.NOT_REACHED as e:
            raise EmbeddingError("unavailable", f"{vendor}: {type(e).__name__}") from None
        if answer.status_code == 502 and _code(answer) in UNREACHABLE:
            # Not `retriable`: a search doesn't wait for a network that is away, and the pipeline comes back by itself.
            raise EmbeddingError("unavailable", f"{vendor}: not reached")
        if answer.status_code == 401 and _code(answer) == KEY_MISSING:
            raise EmbeddingError("key_missing", f"{vendor}: no key on this Mac")
        return HttpResponse(answer.status_code, answer.content, dict(answer.headers))


def _code(answer) -> Optional[str]:
    try:
        body = json.loads(answer.content)
    except ValueError:
        return None
    return body.get("code") if isinstance(body, dict) else None


def account_vendors(tokens=None) -> dict:
    """`tokens` counts a text's tokens; without it the encoding would be downloaded, which this process can't."""
    transport = GatewayTransport()
    return {VoyageVendor.name: VoyageVendor(transport, tokens=tokens), OpenAIVendor.name: OpenAIVendor(transport, tokens=tokens)}
