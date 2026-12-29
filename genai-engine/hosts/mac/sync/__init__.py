"""The Mac half of Build sync (UA-630): the Kotlin proxy's `/api/v1/sync/build`
route stays the server; this package is its client, in the sidecar instead of
the TypeScript SyncEngine Electron ran.

engine.py   the client: scheduling, one run at a time, phases and the status
            posted to Electron
rows.py     the item rows as the wire carries them, both ways
state.py    the pending marks and the account's cursor in engine.sqlite
wire.py     the proxy's routes, through the app: /cloud/* on the host socket
host.py     the status and the vault's part, to and from Electron
routes.py   /engine/sync/* for Electron
blobs.py    the attachments' bytes both ways, through presigned URLs (UA-638)
only_here.py  how much of an account the cloud doesn't have (UA-829)
"""
import contextlib
import logging

logger = logging.getLogger(__name__)

_client = None


def install(client) -> None:
    global _client
    _client = client


def client():
    return _client


async def stop() -> None:
    if _client is not None:
        await _client.stop()


async def pull_before_turn(partition: str, conversation_id: str) -> None:
    """One sync before a turn on a conversation the cloud wrote (engine.SyncClient.pull_before_turn);
    a failure is the sync's, never the turn's."""
    if _client is None:
        return
    try:
        await _client.pull_before_turn(partition, conversation_id)
    except Exception:
        logger.warning("The pull before the turn failed; the turn goes on", exc_info=True)


def changed(account_id: str, table: str, pk: str) -> None:
    """A row written outside the storage port (a coding job's tables): the client marks it."""
    if _client is not None:
        _client.changed(account_id, table, pk)


def leaving(account_id: str) -> contextlib.AbstractAsyncContextManager:
    """Around the removal of the account's rows from this Mac (engine.SyncClient.leaving)."""
    return _client.leaving(account_id) if _client is not None else contextlib.nullcontext()


def is_leaving(account_id: str) -> bool:
    """Whether the account's rows are going from this Mac: nothing is done for it."""
    return _client is not None and _client.is_leaving(account_id)
