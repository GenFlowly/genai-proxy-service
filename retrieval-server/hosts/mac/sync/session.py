"""The real session and status sink: Electron over the host socket. The bearer
comes from `GET /host/account` (hostclient.account_session_async), a refused
token goes back as `POST /host/account/token-rejected`, which Mac-run servers
this Mac holds every secret of from `POST /host/mac-keys`, every status change
as `POST /host/sync-status`, and what a run leaves for Electron's vault (keys to
upload sealed, keys and secrets to forget) as `POST /host/sync-keys`. Tests use
fakes of the two protocols (wire.SessionProvider, engine.StatusSink) and never
reach here.
"""
import logging

from hosts.mac import hostclient
from hosts.mac.sync.wire import NoSession, Session

logger = logging.getLogger(__name__)

TOKEN_REJECTED_PATH = "/host/account/token-rejected"
MAC_KEYS_PATH = "/host/mac-keys"
SYNC_STATUS_PATH = "/host/sync-status"
SYNC_KEYS_PATH = "/host/sync-keys"
HOST_TIMEOUT_S = 10.0


class HostSession:
    async def session(self, partition: str) -> Session:
        try:
            found = await hostclient.account_session_async(partition, timeout=HOST_TIMEOUT_S)
        except hostclient.AccountRefused as e:
            raise NoSession(e.code) from e
        return Session(found.token, str(found.expires_at), found.user_agent)

    async def token_rejected(self, partition: str) -> None:
        try:
            async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
                response = await client.post(TOKEN_REJECTED_PATH, json={})
                response.raise_for_status()
        except Exception as e:
            logger.warning("Could not tell the app its token was refused (%s)", type(e).__name__)

    async def held_servers(self, partition: str, servers: list[dict]) -> list[str]:
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=partition) as client:
            response = await client.post(MAC_KEYS_PATH, json={"servers": servers})
            response.raise_for_status()
            held = response.json().get("held")
            return [h for h in held if isinstance(h, str)] if isinstance(held, list) else []


class HostStatus:
    async def post(self, status: dict) -> None:
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=status.get("account") or "local") as client:
            response = await client.post(SYNC_STATUS_PATH, json=status)
            response.raise_for_status()

    async def post_keys(self, body: dict) -> None:
        async with hostclient.host().async_client(timeout=HOST_TIMEOUT_S, partition=body["account"]) as client:
            response = await client.post(SYNC_KEYS_PATH, json=body)
            response.raise_for_status()
