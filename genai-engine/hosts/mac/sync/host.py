"""The sync client's word with Electron, over the host socket: every status
change as `POST /host/sync-status`, what a run leaves for Electron's vault (keys
to upload sealed, keys and secrets to forget) as `POST /host/sync-keys`, and
which Mac-run servers this Mac holds every secret of from `POST /host/mac-keys`.
Tests use a fake of the protocol (engine.AppLink) and never reach here. The
calls to our API are wire.py's.
"""
from hosts.mac import hostclient

MAC_KEYS_PATH = "/host/mac-keys"
SYNC_STATUS_PATH = "/host/sync-status"
SYNC_KEYS_PATH = "/host/sync-keys"
HOST_TIMEOUT_S = 10.0


class HostLink:
    async def post(self, status: dict) -> None:
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=status.get("account") or "local") as client:
            response = await client.post(SYNC_STATUS_PATH, json=status)
            response.raise_for_status()

    async def post_keys(self, body: dict) -> None:
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=body["account"]) as client:
            response = await client.post(SYNC_KEYS_PATH, json=body)
            response.raise_for_status()

    async def held_servers(self, partition: str, servers: list[dict]) -> list[str]:
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
            response = await client.post(MAC_KEYS_PATH, json={"servers": servers})
            response.raise_for_status()
            held = response.json().get("held")
            return [h for h in held if isinstance(h, str)] if isinstance(held, list) else []
