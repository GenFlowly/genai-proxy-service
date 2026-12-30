"""Search on the Mac: one index over everything the sidecar holds as text,
answered by words and by meaning, offline.

encoding_library cuts, embeds, stores and finds (hosts/mac/rag.py); this
module says when. Documents come from two places:

* The rows of the store: the exchanges of Chat and Build, instructions, parts
  and memories. Every write through the storage port reaches `item_changed`,
  so a row is found by its words moments after it is written. At every start
  `reconcile` compares all rows with the index, so whatever a crash left out
  or behind is put right then.
* The agents' own folder (partition `agent-data`): Electron sends its turns
  and notes to /engine/search/documents.

The vectors are made in the background, newest first, a few chunks at a time,
and stand still while Electron says the Mac is on battery or a run works. Until
an item has them it is found by its words, and by the vectors another model
made of it before: those go when the new model's are complete.

What was deleted is found no more from that moment on: every hit is compared
with its row, whether or not the indexer has got to it.
"""
import json
import logging
import time
from dataclasses import replace
from typing import Iterable, NamedTuple, Optional, Sequence, TypeVar

from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.pipeline.stores import STATE_FAILED
from encoding_library.core.registry import UnknownModel
from encoding_library.core.search.policy import GRANULARITY_CHUNK, Policy, recall_policy, search_policy, tool_policy
from encoding_library.core.types import ChunkRef, Doc, EmbedTarget, Hit

from hosts.mac import legacy_index
from hosts.mac.db import INDEX_DUE
from hosts.mac.embedding import Models
from hosts.mac.indexer import PAGE, Indexer, error_code, replies_to
from hosts.mac.rag import ACCOUNT_KINDS, AGENT_DATA, AGENT_DATA_KINDS, KINDS

logger = logging.getLogger(__name__)

MAX_HITS = 200
# The status route names the exchanges as the app does.
_STATUS_NAMES = {"conversation": "message"}


Results = TypeVar("Results")


class SearchFailed(Exception):
    """Nothing was found, and a part of what there is could not be searched."""


class Found(NamedTuple):
    """The best chunks, the library's mode, and whether a part of the search failed."""
    hits: list[Hit]
    mode: str
    part_failed: bool

    def answer(self, results: Results) -> Results:
        """What the caller made of the hits. With none it isn't known that there are none: SearchFailed."""
        if self.part_failed and not results:
            raise SearchFailed("a part of the search failed and nothing was found")
        return results


class Index:
    """What the engine asks and tells the library, for the accounts of this Mac."""

    def __init__(self, rag, database):
        self.rag = rag
        self.db = database
        self.models = Models(database, rag)
        # The local models that answered: until one has, it embeds nothing, and a search goes by words.
        self._answered: set[str] = set()
        self._not_ready: Optional[str] = None

    # --- the model -------------------------------------------------------------
    @property
    def ready(self) -> bool:
        return self.models.local() in self._answered

    def target(self, partition: str) -> Optional[EmbedTarget]:
        model = self.models.of(partition)
        return None if self.models.is_local(model) and model not in self._answered else self.models.target(partition, model)

    def earlier_models(self, partition: str) -> list[str]:
        """The models that embedded items of the partition before, but for those whose vectors its own model finds."""
        own = self.models.of(partition)
        current = self.models.spec(own)
        return [model for model in self.rag.vectors.models(partition, besides=[current] if current else []) if model != own
                if current is None or (spec := self.models.spec(model)) is None or spec.space != current.space]

    def _asks_with(self, partition: str) -> Optional[EmbedTarget]:
        """What a question is embedded with: the partition's model, or while that can't be asked an earlier one."""
        if target := self.target(partition):
            return target
        found = (self.models.target(partition, model) for model in self.earlier_models(partition) if self.models.installed(model))
        return next(filter(None, found), None)

    def semantic(self) -> str:
        """`paused_offline`: a vendor's model can't be reached. `rebuilding`: an earlier model's vectors still answer."""
        partitions = [*self.accounts(), AGENT_DATA]
        if self.models.offline and not all(self.models.is_local(self.models.of(partition)) for partition in partitions):
            return "paused_offline"
        return "rebuilding" if any(map(self.earlier_models, partitions)) else "ready"

    def warm(self) -> bool:
        """Loads the local model, so that no search waits for it. False while it isn't on this Mac."""
        model = self.models.local()
        try:
            self.rag.embed_query(AGENT_DATA, EmbedTarget(model), "ready")
        except (UnknownModel, EmbeddingError) as e:
            if self._not_ready != (code := error_code(e)):
                self._not_ready = code
                logger.info("Search goes by words: the model is not ready code=%s", code)
            return False
        self._answered.add(model)
        return True

    # --- one item --------------------------------------------------------------
    def put(self, doc: Doc) -> None:
        most = self.rag.config.max_document_chars
        if len(doc.text) > most:
            doc = replace(doc, text=doc.text[:most])
        self.rag.ingest(doc, target=EmbedTarget(self.models.of(doc.partition)))

    def sync_item(self, partition: str, kind: str, key: str) -> bool:
        """The item in the index as its record is now. True when that changed something."""
        doc = self.rag.records.load(partition, kind, key)
        held = self.rag.text.get([ChunkRef(partition, kind, key, 0)])
        if doc is None:
            if held:
                self.rag.delete(partition, kind, key)
            if not self.shows(ChunkRef(partition, kind, key, 0)):
                legacy_index.forget(self.db, partition, kind, key)
            return bool(held)
        # A sync can bring a row back to an earlier version, and a chat can move between Chat and Build without a new
        # one: over either the library would keep what it has.
        if held and (held[0].version > doc.version or held[0].scope != doc.scope):
            self.rag.delete(partition, kind, key)
        self.put(doc)
        return True

    def shows(self, ref: ChunkRef) -> bool:
        """Whether the store still has the item, not deleted. A question that has its reply is shown by it."""
        if ref.kind not in ACCOUNT_KINDS:
            return True
        if self.rag.records.load(ref.partition, ref.kind, ref.key) is not None:
            return True
        if ref.kind != "conversation" or not (replies := replies_to(self.db, ref.partition, ref.key)):
            return False
        row = self.db.conn().execute("SELECT body FROM items WHERE account_id = ? AND tbl = 'Message' AND pk = ?",
                                     (ref.partition, ref.key)).fetchone()
        return (row is not None and not is_deleted(json.loads(row[0]))
                and any(self.rag.records.load(ref.partition, ref.kind, reply) is not None for reply in replies))

    def _shown(self, hits: list[Hit]) -> list[Hit]:
        """Without what was deleted and hasn't left the index yet."""
        known: dict[tuple, bool] = {}
        for ref in (hit.ref for hit in hits):
            if ref.item not in known:
                try:
                    known[ref.item] = self.shows(ref)
                except Exception as e:
                    logger.warning("A hit's row could not be read code=%s", error_code(e))
                    known[ref.item] = False
        return [hit for hit in hits if known[hit.ref.item]]

    def versions(self, partition: str, kind: str) -> dict[str, int]:
        out: dict[str, int] = {}
        after = None
        while page := self.rag.text.items(partition, kind, after=after, limit=PAGE):
            out.update(page)
            after = page[-1][0]
        return out

    # --- the agents' folder ----------------------------------------------------
    def put_agent_document(self, kind: str, key: str, text: str, *, created_at, scope, parent, meta: dict) -> bool:
        """False when the index has this `rev` of it."""
        held = self.rag.text.get([ChunkRef(AGENT_DATA, kind, key, 0)])
        if held and held[0].meta.get("rev") == meta.get("rev") and held[0].scope == scope:
            return False
        version = max(int(time.time() * 1000), held[0].version + 1 if held else 0)
        self.put(Doc(AGENT_DATA, kind, key, text, version, created_at=created_at, scope=scope, parent=parent, meta=meta))
        return True

    def agent_revs(self, kind: str) -> dict[str, Optional[str]]:
        keys = list(self.versions(AGENT_DATA, kind))
        return {chunk.ref.key: chunk.meta.get("rev") for at in range(0, len(keys), PAGE)
                for chunk in self.rag.text.get([ChunkRef(AGENT_DATA, kind, key, 0) for key in keys[at:at + PAGE]])}

    def keep_agent_documents(self, kind: str, keys: Iterable[str]) -> int:
        """Removes the folder's documents of a kind that aren't among `keys`."""
        gone = set(self.versions(AGENT_DATA, kind)) - set(keys)
        for key in gone:
            self.rag.delete(AGENT_DATA, kind, key)
        legacy_index.complete(self.db, [kind])
        return len(gone)

    # --- search ----------------------------------------------------------------
    def find(self, query: str, partition: str, *, kinds: Sequence[str], scopes=None, parents=None, top_n: int,
             policy: Optional[Policy] = None, among: Optional[Iterable[str]] = None) -> Found:
        """The best chunks of one partition. `among`: only these items of the one kind. The caller answers through
        `Found.answer`."""
        config = self.rag.config
        policy = policy or search_policy(config, granularity=GRANULARITY_CHUNK)
        target = self._asks_with(partition)
        asked = dict(top_n=top_n, policy=policy, targets={partition: target} if target else {},
                     earlier=lambda partition, spec: self.models.target(partition, spec.id))
        if among is not None:
            (kind,) = kinds
            found = self.rag.search([], query, kinds=kinds, grants={partition: [(kind, key) for key in among]},
                                    searcher=partition, **asked)
        else:
            found = self.rag.search([partition], query, kinds=kinds, scopes=scopes, parents=parents, **asked)
        hits = self._shown(list(found.hits))
        if among is None and len(hits) < top_n:
            hits += self._shown(legacy_index.find(self, query, partition, kinds=kinds, scopes=scopes, parents=parents,
                                                  limit=top_n - len(hits)))
        return Found(hits, found.mode, found.part_failed)

    def floor(self, partition: str, least: float) -> float:
        """The caller's floor, or the model's own where that is higher: each model's cosines lie elsewhere."""
        try:
            return max(least, self.rag.spec(self.models.of(partition)).floor or 0.0)
        except UnknownModel:
            return least

    # --- partitions ------------------------------------------------------------
    def drop_partition(self, partition: str) -> None:
        """Everything of a partition whose rows went, or went to another one (storage marks it in the same transaction)."""
        self.rag.delete_partition(partition)
        self.models.forget(partition)
        self.db.conn().execute("DELETE FROM engine_meta WHERE key = ?", (INDEX_DUE + partition,))

    def try_vendors_again(self) -> None:
        """Ends the waits that the failures of a vendor out of reach left."""
        for partition in self.accounts():
            if not self.models.is_local(self.models.of(partition)) and self.rag.pending.held(partition):
                self.rag.pending.hold(partition, None)

    def accounts(self) -> list[str]:
        return [r[0] for r in self.db.conn().execute("SELECT DISTINCT account_id FROM items").fetchall()]

    def waiting(self, partition: str, kind: str) -> int:
        """The items of a kind whose vectors are still to be made; one that was given up on is found by its words."""
        return sum(row.state != STATE_FAILED for row in self.rag.pending.of_kind(partition, kind))

    def unfinished(self, partition: str) -> bool:
        return any(self.rag.pending.of_kind(partition, kind) for kind in KINDS)

    def waiting_in_all(self) -> int:
        return sum(count for (_, state), count in self.rag.pending.counts().items() if state != STATE_FAILED)

    def counts(self) -> dict[str, dict[str, int]]:
        """Chunks per kind, and how many of them have all they get."""
        out = {_STATUS_NAMES.get(kind, kind): {"indexed": 0, "total": 0} for kind in KINDS}
        for partition in [*self.accounts(), AGENT_DATA]:
            for kind in AGENT_DATA_KINDS if partition == AGENT_DATA else ACCOUNT_KINDS:
                total = done = self.rag.text.count(partition, kind)
                if total and self.waiting(partition, kind):
                    done = min(total, self._embedded(partition, kind))
                entry = out[_STATUS_NAMES.get(kind, kind)]
                entry["total"] += total
                entry["indexed"] += done
        return out

    def _embedded(self, partition: str, kind: str) -> int:
        spec = self.models.spec(self.models.of(partition))
        same = [spec, *(other for model in self.rag.vectors.models(partition, kinds=[kind], besides=[spec])
                        if (other := self.models.spec(model)) and other.space == spec.space)] if spec else []
        return sum(self.rag.vectors.count(partition, each, kind) for each in same)


class LocalSearchPort:
    """ports.search on the Mac: knowledge search over the account's past
    conversations and memory recall, from the one index."""

    def __init__(self, idx: Index, storage):
        self.index = idx
        self.storage = storage

    def _exchanges_of(self, account_id: str, message_ids: Iterable[str]) -> set[str]:
        """The ids of these messages and of the ones they answer: an exchange is found under either."""
        out = set()
        for message_id in message_ids:
            out.add(message_id)
            row = self.storage.get_item(account_id, "Message", {"messageId": message_id}) or {}
            if row.get("previousMessageId"):
                out.add(row["previousMessageId"])
        return out

    def knowledge(self, account_id, query, *, top_n, min_score, exclude_message_ids=(), conversation_keys=None):
        from graph.visibility import unique_texts

        if conversation_keys is not None and not conversation_keys:
            return []
        excluded = self._exchanges_of(account_id, exclude_message_ids)
        config = self.index.rag.config
        found = self.index.find(query, account_id, kinds=["conversation"], parents=conversation_keys,
                                top_n=top_n + config.candidates,
                                policy=tool_policy(config, floor=self.index.floor(account_id, min_score)))
        titles: dict[str, Optional[str]] = {}
        out = []
        for hit in found.hits:
            if hit.ref.key in excluded:
                continue
            if hit.parent not in titles:
                row = self.storage.get_item(account_id, "Conversation", {"conversationId": hit.parent})
                titles[hit.parent] = None if row is None or is_deleted(row) else (row.get("title") or "")
            if titles[hit.parent] is None:
                continue
            result = {"id": f"{hit.ref.key}#{hit.ref.n}", "distance": hit.cosine if hit.cosine is not None else 0.0,
                      "entity": {"note_value": hit.text, "conversation_key": hit.parent, "message_key": hit.ref.key},
                      "source_collection": "conversation_local"}
            if titles[hit.parent]:
                result["conversation_title"] = titles[hit.parent]
            out.append(result)
        return found.answer(unique_texts(out)[:top_n])

    def memories(self, account_id, query, *, top_k, min_score, among=None):
        """A memory found by its words alone has no cosine: it stands with the least one that counts."""
        if among is not None and not among:
            return []
        config = self.index.rag.config
        found = self.index.find(query, account_id, kinds=["memory"], among=among, top_n=top_k,
                                policy=recall_policy(config, floor=self.index.floor(account_id, min_score)))
        return found.answer([(hit.ref.key, hit.cosine if hit.cosine is not None else min_score) for hit in found.hits])


def is_deleted(row: dict) -> bool:
    return bool(row.get("is_delete") or row.get("deletedAt") or row.get("archivedAt") or row.get("archived"))


# --- the process's one index --------------------------------------------------

_index: Optional[Index] = None
_indexer: Optional[Indexer] = None


def install(database, rag, storage) -> Index:
    """Opens the index on the store; storage writes reach the indexer from now on."""
    global _index, _indexer
    legacy_index.open_index(database)
    _index = Index(rag, database)
    _indexer = Indexer(_index)
    storage.add_listener(item_changed)
    storage.add_partition_listener(partition_changed)
    return _index


def index() -> Index:
    if _index is None:
        raise RuntimeError("the search index is not installed")
    return _index


def indexer() -> Indexer:
    if _indexer is None:
        raise RuntimeError("the search index is not installed")
    return _indexer


def model_ready() -> bool:
    return _index is not None and _index.ready


def models_changed() -> None:
    """Another model embeds a partition: the indexer makes what its vectors lack, and drops the earlier ones after that."""
    if _indexer is not None:
        _indexer.look_for_missing()


def set_offline(offline: bool) -> None:
    index().models.offline = offline
    if not offline:
        index().try_vendors_again()
        indexer().poke()


def item_changed(account_id: str, table: str, pk: str) -> None:
    """The hook: a row of the store was written or deleted. Cheap; the indexer
    reads the row later on its own thread."""
    if _indexer is not None:
        _indexer.changed(account_id, table, pk)


def partition_changed(partition: str) -> None:
    """Its rows were removed, or are another partition's: those are indexed again there, in the background."""
    if _index is None:
        return
    _index.drop_partition(partition)
    _indexer.compare_soon()


async def start() -> None:
    if _indexer is not None:
        _indexer.start()


async def stop() -> None:
    if _indexer is not None:
        await _indexer.stop()


def reset() -> None:
    """Forget the process's index (tests)."""
    global _index, _indexer
    _index = _indexer = None
