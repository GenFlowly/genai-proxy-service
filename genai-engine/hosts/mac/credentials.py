"""No keys on the Mac (I-9 rule 3): every vendor call carries this marker in
place of a key, and the gateway puts the partition's real key in its place.
Whether a key exists is the vault's to answer: has_key asks Electron for the
partition's key names (hosts/mac/keys.py), never a value. Web search's
credential is the marker too, sent to the gateway's tavily route.

A connector's key is the vault's names of its values (GET /host/connector-keys):
each value stands as its marker, `gateway.key.<name>.`, which the connector
gateway replaces with the value only where the saved template puts it
(connector_net.py). Its addresses are the gateway's to check, but where the
request puts it is checked here as in the cloud (keys.misplaced_key). A ref the
vault doesn't hold has no key, so its tool reads as not connected."""
import logging
import re
import threading
import time

from graph_tools.providers.keys import StoredKey
from ports.credentials import GATEWAY

logger = logging.getLogger(__name__)

_CACHE_SEC = 2.0
# The names a template can put a value by ({{credential.<name>}}, graph_tools/providers/template.py).
_NAME = re.compile(r"[A-Za-z0-9_]{1,100}")
_cache: dict[str, tuple[float, dict]] = {}
_cache_lock = threading.Lock()


def marker(name: str) -> str:
    """What stands for the value named `name` of a connector's key."""
    return f"gateway.key.{name}."


def connector_keys(partition: str) -> dict[str, list[str]]:
    """{credentialRef: [the names of its values]} for every connector key the vault holds for the partition, kept
    for _CACHE_SEC. A blocking call; raises when the app gives no answer."""
    from hosts.mac import hostclient

    with _cache_lock:
        hit = _cache.get(partition)
        if hit and time.monotonic() - hit[0] < _CACHE_SEC:
            return hit[1]
    with hostclient.host().client(timeout=5.0, partition=partition) as client:
        response = client.get("/host/connector-keys")
        response.raise_for_status()
        said = response.json()
    held = {}
    for ref, names in ((said or {}).get("keys") or {}).items() if isinstance(said, dict) else ():
        if isinstance(ref, str) and ref and isinstance(names, list):
            held[ref] = [name for name in names if isinstance(name, str) and _NAME.fullmatch(name)]
    with _cache_lock:
        _cache[partition] = (time.monotonic(), held)
    return held


def forget(partition: str | None = None) -> None:
    with _cache_lock:
        if partition is None:
            _cache.clear()
        else:
            _cache.pop(partition, None)


class GatewayCredentials:
    def llm(self, account_id, provider, platform_key_id=None):
        return {f"{provider}_api_key": GATEWAY}

    def api_key(self, account_id, provider):
        return GATEWAY

    def tools(self, account_id, refs):
        from hosts.mac import keys

        out, held = {}, None
        for ref in refs:
            if not ref:
                continue
            if keys.is_web_search(ref):
                out[ref] = StoredKey(ref, {"api_key": GATEWAY}, any_place=True)
                continue
            if held is None:
                held = connector_keys(account_id)
            names = held.get(ref)
            if names:
                out[ref] = StoredKey(ref, {name: marker(name) for name in names})
        return out

    def has_key(self, account_id, provider):
        from hosts.mac import keys

        return keys.has_provider_key(account_id, provider)
