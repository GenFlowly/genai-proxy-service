"""Which model embeds a partition's texts.

* The local model embeds everything: granite, or another one that is on this
  Mac and that the person chose.
* An account whose switch is on (off by default: it costs the person tokens)
  is embedded with the account's own model, as the cloud has it, while this
  Mac's vault holds that vendor's key (hosts/mac/sync/embedding.py asks both).
  The agents' folder and This Mac's own partition never are.
* What was decided stays in the file until there is an answer that says
  otherwise. Another model embeds every text again, and a vendor's is paid for,
  so a cloud or a vault that doesn't answer changes nothing.
"""
from typing import Optional

from encoding_library.core.registry import LOCAL_VENDOR, ChunkParams, ModelSpec, UnknownModel, split_model_id
from encoding_library.core.types import EmbedTarget

from hosts.mac.embed_gateway import ACCOUNT_VENDORS
from hosts.mac.rag import AGENT_DATA, GRANITE

LOCAL_MODEL = "embedding_model"
ACCOUNT_KEY = "embedding_account_key:"
ACCOUNT_MODEL = "embedding_account_model:"
THIS_MAC = "local"


class ModelRefused(ValueError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


class Models:
    """The model of each partition, over the engine's settings."""

    def __init__(self, database, rag):
        self._db = database
        self._rag = rag
        # Electron says so (hosts/mac/routes/search.py). A vendor's model then embeds nothing, and searches go by words.
        self.offline = False

    def spec(self, model_id: str) -> Optional[ModelSpec]:
        try:
            return self._rag.spec(model_id)
        except UnknownModel:
            return None

    def installed(self, model_id: str) -> bool:
        """Whether the model can embed on this Mac: a local one's files are here, a vendor's is one the engine knows."""
        spec = self.spec(model_id)
        return spec is not None and self._rag.vendor(spec).available(spec, THIS_MAC)

    def _usable(self, model_id: str) -> str:
        """The code of why the model can't embed here, or "". The word index is cut once, for every model: one that
        needs other chunks would need every text cut again, and the agents' folder is not here to cut."""
        if not self.installed(model_id):
            return "EMBEDDING_MODEL_NOT_INSTALLED"
        return "" if self.spec(model_id).chunk_params == ChunkParams() else "EMBEDDING_MODEL_CHUNKS_DIFFER"

    # --- the local model ---------------------------------------------------------
    def local(self) -> str:
        chosen = self._db.meta(LOCAL_MODEL)
        return chosen if chosen and chosen != GRANITE and not self._usable(chosen) else GRANITE

    def choose(self, model_id: str) -> None:
        if model_id != GRANITE:
            if split_model_id(model_id)[0] != LOCAL_VENDOR:
                raise ModelRefused("EMBEDDING_MODEL_NOT_INSTALLED")
            if refused := self._usable(model_id):
                raise ModelRefused(refused)
        self._db.set_meta(LOCAL_MODEL, model_id)

    # --- the account's model -------------------------------------------------------
    def uses_account_key(self, partition: str) -> bool:
        return self._db.meta(ACCOUNT_KEY + partition) == "1"

    def use_account_key(self, partition: str, on: bool) -> None:
        if partition in (AGENT_DATA, THIS_MAC):
            raise ModelRefused("ACCOUNT_REQUIRED")
        if on:
            self._db.set_meta(ACCOUNT_KEY + partition, "1")
        else:
            self.forget(partition)

    def set_account_model(self, partition: str, model_id: Optional[str]) -> bool:
        """The model the account embeds with, None for none it has a key for here. True when that changed the partition's."""
        if model_id and (split_model_id(model_id)[0] not in ACCOUNT_VENDORS or self._usable(model_id)):
            model_id = None

        def write(conn):
            # The switch can have been turned off while the cloud was asked.
            on = conn.execute("SELECT 1 FROM engine_meta WHERE key = ? AND value = '1'", (ACCOUNT_KEY + partition,)).fetchone()
            was = conn.execute("SELECT value FROM engine_meta WHERE key = ?", (ACCOUNT_MODEL + partition,)).fetchone()
            now = model_id if on else None
            if (was and was[0]) == now:
                return False
            conn.execute("DELETE FROM engine_meta WHERE key = ?", (ACCOUNT_MODEL + partition,))
            if now:
                conn.execute("INSERT INTO engine_meta (key, value) VALUES (?, ?)", (ACCOUNT_MODEL + partition, now))
            return True

        return self._db.write(write)

    def forget(self, partition: str) -> None:
        self._db.write(lambda conn: conn.execute("DELETE FROM engine_meta WHERE key IN (?, ?)",
                                                 (ACCOUNT_KEY + partition, ACCOUNT_MODEL + partition)))

    # --- what a partition is embedded with ---------------------------------------------
    def of(self, partition: str) -> str:
        theirs = None if partition in (AGENT_DATA, THIS_MAC) else self._db.meta(ACCOUNT_MODEL + partition)
        return theirs or self.local()

    def is_local(self, model_id: str) -> bool:
        return split_model_id(model_id)[0] == LOCAL_VENDOR

    def is_out_of_use(self, partition: str, model_id: str) -> bool:
        """Whether the person ended the use of the model here: a local one was removed, or the account's switch is off."""
        return not (self.installed(model_id) if self.is_local(model_id) else self.uses_account_key(partition))

    def target(self, partition: str, model_id: str) -> Optional[EmbedTarget]:
        """None while the model can't be asked. An account whose switch is off asks no vendor, not even for a question to
        the vectors that vendor made before. A vendor's target has the partition where a key would be: whose key the
        gateway adds. The library never embeds two keys' texts in one call."""
        if self.is_local(model_id):
            return EmbedTarget(model_id)
        if self.offline or partition in (AGENT_DATA, THIS_MAC) or not self.uses_account_key(partition):
            return None
        return EmbedTarget(model_id, partition)
