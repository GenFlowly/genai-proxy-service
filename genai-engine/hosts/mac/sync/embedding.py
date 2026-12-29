"""The model an account embeds with, for an account whose "Use my embedding
key on this Mac" is on (hosts/mac/embedding.py).

The proxy names it (`GET /api/v1/sync/embedding-model`), and it counts while
this Mac's vault holds that vendor's key. It is asked after every pull, when
an embedding key is stored or removed here, and when the switch is turned on.
Nothing is asked for an account whose switch is off, and no answer, of the
proxy or the vault, changes nothing.
"""
import asyncio
import logging
from typing import Callable, Optional

from encoding_library.core.registry import split_model_id

from hosts.mac import keys as vault_keys
from hosts.mac.sync import wire
from hosts.mac.threads import in_thread

logger = logging.getLogger(__name__)

MODEL_PATH = "/api/v1/sync/embedding-model"


class AccountModel:
    def __init__(self, client, models, changed: Callable[[], None]):
        self._client = client
        self._models = models
        self._changed = changed
        self._task: Optional[asyncio.Task] = None
        self._again = False

    def page_applied(self, partition: str, page: dict) -> None:
        if not page.get("hasMore"):
            self._schedule(partition)

    def keys_changed(self, partition: str) -> None:
        if partition == self._client.partition():
            self._schedule(partition)

    def _schedule(self, partition: str) -> None:
        if self._task is not None:
            self._again = True
            return
        self._task = self._client.spawn(self.settle(partition), partition)
        self._task.add_done_callback(self._done)

    def _done(self, task: asyncio.Task) -> None:
        self._task = None
        if not task.cancelled() and (error := task.exception()) is not None:
            logger.warning("The account's embedding model could not be settled code=%s", type(error).__name__)
        if self._again:
            self._again = False
            if partition := self._client.partition():
                self._schedule(partition)

    async def settle(self, partition: str) -> None:
        line: Optional[wire.Wire] = getattr(self._client, "_wire", None)
        if line is None or self._client.partition() != partition:
            return
        if not await in_thread(self._models.uses_account_key, partition):
            return
        try:
            reply = await line._call("GET", MODEL_PATH)
        except wire.Unreachable:
            return
        if reply.status != 200 or not isinstance(reply.body, dict):
            logger.info("The account's embedding model was not answered status=%s code=%s", reply.status, reply.code)
            return
        model = reply.body.get("model")
        if await in_thread(self._set, partition, model if isinstance(model, str) else None):
            self._changed()

    def _set(self, partition: str, model: Optional[str]) -> bool:
        if model:
            held = vault_keys.held(partition, "embedding", split_model_id(model)[0])
            if held is None:
                return False
            model = model if held else None
        return self._models.set_account_model(partition, model)


_account_model: Optional[AccountModel] = None


def register(client, models, changed: Callable[[], None]) -> AccountModel:
    global _account_model
    _account_model = AccountModel(client, models, changed)
    client.appliers.append(_account_model.page_applied)
    vault_keys.embedding_key_listeners.append(_account_model.keys_changed)
    return _account_model


def account_model() -> AccountModel:
    if _account_model is None:
        raise RuntimeError("the account's embedding model is not registered")
    return _account_model
