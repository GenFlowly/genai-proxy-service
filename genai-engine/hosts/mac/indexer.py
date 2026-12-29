"""Keeps the Mac's search index (hosts/mac/search.py) up to date in the
background: rows that changed, everything once at start, and the vectors."""
import asyncio
import datetime
import json
import logging
import threading
import time
from typing import Iterable, Optional

from encoding_library.core.config import MODE_BATCH
from encoding_library.core.types import ChunkRef, EmbedTarget

from hosts.mac import legacy_index
from hosts.mac.db import index_due
from hosts.mac.rag import ACCOUNT_KINDS, AGENT_DATA, AGENT_DATA_KINDS
from hosts.mac.threads import in_thread

logger = logging.getLogger(__name__)

PAUSE_REASONS = ("battery", "job", "user")
# Chunks of one step of the background pass, and the seconds after which it asks for no more of them. A vendor's call is
# not begun with less than 15 s left (encoding_library.adapters._hosted, LEAST_SECONDS_LONG).
STEP_CHUNKS = 16
STEP_SECONDS = 30.0
IDLE_WAIT_SECONDS = 30
RUN_WAIT_SECONDS = 2
FAILED_WAIT_SECONDS = 5
PAGE = 500

_KIND_OF_TABLE = {"Message": "conversation", "CustomerMemory": "memory", "Instructions": "instruction",
                  "Parts": "part", "CustomerParts": "part"}


def _now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def error_code(error: BaseException) -> str:
    """What a log line may say of an error: never its message, which can quote a text."""
    return getattr(error, "code", None) or type(error).__name__


class Indexer:
    """Keeps the index current: the rows the store reports, a comparison of
    everything at start, and the vectors, made in the background. The loop's
    thread does all of it, one thing after the other."""

    def __init__(self, index):
        self.index = index
        self.rag = index.rag
        self.paused: set[str] = set()
        self._queue: dict[tuple[str, str, str], None] = {}
        self._queue_lock = threading.Lock()
        self._wake: Optional[asyncio.Event] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._task: Optional[asyncio.Task] = None
        self._stopped = False
        self._compare_all = True
        self._looked_for_missing = False
        self.phase = "idle"
        self.last_error: Optional[str] = None
        self.last_indexed_at: Optional[str] = None
        self.progress: Optional[dict] = None
        self._items_embedded = 0
        self._embed_seconds = 0.0

    # --- the hook --------------------------------------------------------------
    def changed(self, account_id: str, table: str, pk: str) -> None:
        if table not in _KIND_OF_TABLE and table != "Conversation":
            return
        with self._queue_lock:
            self._queue[(account_id, table, pk)] = None
        self.poke()

    def poke(self) -> None:
        loop, wake = self._loop, self._wake
        if loop is None or wake is None:
            return
        try:
            loop.call_soon_threadsafe(wake.set)
        except RuntimeError:
            pass

    def pause(self, reasons: Iterable[str]) -> None:
        self.paused = {r for r in reasons if r in PAUSE_REASONS}
        self.poke()

    # --- from rows to items ----------------------------------------------------
    def apply(self, account_id: str, table: str, pk: str) -> None:
        if table == "Conversation":
            self._sync_conversation(account_id, pk)
        elif table == "Message":
            self._sync_message(account_id, pk)
        elif table == "CustomerMemory":
            self.index.sync_item(account_id, "memory", pk)
        else:
            self.index.sync_item(account_id, _KIND_OF_TABLE[table], self._item_id(account_id, table, pk))

    def _row(self, account_id: str, table: str, pk: str) -> Optional[dict]:
        row = self.index.db.conn().execute("SELECT body FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                                           (account_id, table, pk)).fetchone()
        return json.loads(row[0]) if row else None

    def _item_id(self, account_id: str, table: str, pk: str) -> str:
        """The id of the item that a version's row is of. A row that is gone has it before the `#` of its key."""
        row = self._row(account_id, table, pk) or {}
        snapshot = row.get("snapshot") if isinstance(row.get("snapshot"), dict) else {}
        name = "instructionId" if table == "Instructions" else "partId"
        return snapshot.get(name) or row.get(name) or snapshot.get("id") or row.get("id") or pk.split("#", 1)[0]

    def _sync_message(self, account_id: str, message_id: str) -> None:
        """An exchange has two rows. The reply's id is its key, and the question alone is a document until the reply
        is there: so a change of either is put right under both ids, the reply first."""
        row = self._row(account_id, "Message", message_id)
        if row is None:
            held = self.rag.text.get([ChunkRef(account_id, "conversation", message_id, 0)])
            self.index.sync_item(account_id, "conversation", message_id)
            if held and held[0].parent:
                self._sync_conversation(account_id, held[0].parent)
            return
        for key in [*self._replies(account_id, message_id), message_id, row.get("previousMessageId")]:
            if key:
                self.index.sync_item(account_id, "conversation", key)

    def _replies(self, account_id: str, message_id: str) -> list[str]:
        return [r[0] for r in self.index.db.conn().execute(legacy_index.REPLIES, (account_id, message_id)).fetchall()]

    def _sync_conversation(self, account_id: str, conversation_id: str) -> None:
        """The exchanges of a conversation that was changed, moved, archived or removed."""
        rows = self.index.db.conn().execute(
            "SELECT pk FROM items WHERE account_id = ? AND tbl = 'Message' AND json_extract(body, '$.conversationId') = ?",
            (account_id, conversation_id)).fetchall()
        for key in dict.fromkeys([*(r[0] for r in rows), *self._under(account_id, conversation_id)]):
            self._compare(account_id, "conversation", key)

    def _under(self, account_id: str, conversation_id: str) -> list[str]:
        keys: list[str] = []
        while page := self.rag.text.items(account_id, "conversation", parent=conversation_id,
                                          after=keys[-1] if keys else None, limit=PAGE):
            keys += [key for key, _ in page]
        return keys

    def _compare(self, partition: str, kind: str, key: str) -> bool:
        """`sync_item` for an item that is most likely in the index as it is."""
        doc = self.rag.records.load(partition, kind, key)
        held = self.rag.text.get([ChunkRef(partition, kind, key, 0)])
        if (doc is None and not held) or (doc and held and (held[0].version, held[0].scope) == (doc.version, doc.scope)):
            return False
        return self.index.sync_item(partition, kind, key)

    def reconcile(self) -> dict:
        """Every row of the store against the index: what differs is indexed, what has no row any more goes. It goes
        on where it was cut off, since what is done is found equal."""
        totals = {"changed": 0, "removed": 0}
        for account_id in self.index.accounts():
            # The chats last: they take the longest, and until then the earlier index answers for them.
            for kind in sorted(ACCOUNT_KINDS, key=lambda kind: kind == "conversation"):
                self._reconcile_kind(account_id, kind, totals)
        return totals

    def _reconcile_kind(self, account_id: str, kind: str, totals: dict) -> None:
        held = self.index.versions(account_id, kind)
        present, differing = set(), []
        for doc in self.rag.records.iter_docs(account_id, kind):
            present.add(doc.key)
            if held.get(doc.key) != doc.version:
                differing.append((doc.created_at or "", doc.key))
        for _, key in sorted(differing, reverse=True):
            self._apply_queued()
            if self._stopped:
                return
            totals["changed"] += self.index.sync_item(account_id, kind, key)
        for key in set(held) - present:
            totals["removed"] += self.index.sync_item(account_id, kind, key)

    def _complete(self) -> bool:
        """Whether the word index holds every item of every account."""
        return all({doc.key for doc in self.rag.records.iter_docs(account_id, kind)} <= set(self.index.versions(account_id, kind))
                   for account_id in self.index.accounts() for kind in ACCOUNT_KINDS)

    # --- the loop --------------------------------------------------------------
    def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        """Ends once the storage call it is in has."""
        self._stopped = True
        self.poke()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass

    def _apply_queued(self) -> int:
        with self._queue_lock:
            rows = list(self._queue)
            self._queue.clear()
        for account_id, table, pk in rows:
            try:
                self.apply(account_id, table, pk)
            except Exception as e:
                self.last_error = "SEARCH_INDEX_FAILED"
                logger.warning("A row could not be indexed table=%s code=%s", table, error_code(e))
        return len(rows)

    def compare_soon(self) -> None:
        self._compare_all = True
        self.poke()

    def _runs_active(self) -> bool:
        from hosts.mac import awake

        return awake.active_runs() > 0

    def held(self) -> bool:
        """Standing still: a pause reason, or a run working right now (it gets the CPU)."""
        return bool(self.paused) or self._runs_active()

    def look_for_missing(self) -> None:
        self._looked_for_missing = False
        self.poke()

    def _queue_missing(self, partition: str) -> int:
        """Queues the items without vectors of the partition's model: they were lost, or another model made them."""
        model = self.index.models.of(partition)
        if self.index.models.spec(model) is None:
            return 0
        queued = 0
        for kind in AGENT_DATA_KINDS if partition == AGENT_DATA else ACCOUNT_KINDS:
            after = None
            while not self._stopped:
                page = self.rag.queue_missing(partition, kind, EmbedTarget(model), after=after, limit=PAGE)
                queued += page.queued
                if (after := page.next) is None:
                    break
        return queued

    def _partitions(self) -> list[str]:
        return [*self.index.accounts(), AGENT_DATA]

    def _drop_earlier(self) -> None:
        """The vectors of a partition's earlier models, once its own model has embedded every item. An item it could not
        embed keeps them: they are what finds it by its meaning."""
        for partition in self._partitions():
            earlier = self.index.earlier_models(partition)
            if not earlier or self._stopped or self.index.unfinished(partition) or self._queue_missing(partition):
                continue
            model = self.index.models.of(partition)
            if self.index.models.spec(model) is None or self.index.earlier_models(partition) != earlier:
                continue
            for old in earlier:
                self.rag.vectors.delete(partition, model=old)
            logger.info("The vectors of %d earlier model(s) were dropped", len(earlier))

    def embed_step(self) -> int:
        """How much one step did, 0 when another one now would do no more. It ends early for the time it takes; what it
        began, the next one goes on with."""
        started = time.monotonic()
        done = self.rag.embed_pending(targets=self.index.target, mode=MODE_BATCH, limit=STEP_CHUNKS,
                                      deadline=time.time() + STEP_SECONDS)
        took = time.monotonic() - started
        if done.items:
            self._embed_seconds += took
            self._items_embedded += done.items
            if self.progress is not None:
                self.progress["done"] += done.items
        return done.items + done.dropped + done.not_allowed + (1 if done.stopped and took > STEP_SECONDS / 2 else 0)

    def _embed_some(self) -> None:
        """Embeds until nothing is due, something else is to be done, or the Mac is to stand still."""
        embedded = 0
        while not (self._stopped or self.held() or self._queue or self._compare_all):
            if not self._looked_for_missing:
                # Before the look: a model that changes meanwhile is looked for again.
                self._looked_for_missing = True
                try:
                    for partition in self._partitions():
                        self._queue_missing(partition)
                except Exception:
                    self._looked_for_missing = False
                    raise
            waiting = self.index.waiting_in_all()
            if waiting and self.progress is None:
                self.phase, self.progress = "embedding", {"done": 0, "total": waiting}
            done = self.embed_step() if waiting else 0
            embedded += done
            if not done:
                self.progress = None
                if embedded:
                    self.last_indexed_at = _now_iso()
                if self._looked_for_missing:
                    self._drop_earlier()
                return

    def work(self) -> None:
        """Everything there is to do now."""
        if not self.index.ready:
            self.index.warm()
        if self._compare_all or self._queue:
            self.phase = "indexing"
        if self._compare_all:
            self._compare_all = False
            try:
                self._compare_everything()
            except Exception:
                self._compare_all = True
                raise
        self._apply_queued()
        self._embed_some()
        self.phase = "paused" if self.held() and self.index.waiting_in_all() else "idle"

    def _compare_everything(self) -> None:
        for partition in index_due(self.index.db):
            self.index.drop_partition(partition)
        totals = self.reconcile()
        logger.info("Search index compared with the store: %d changed, %d removed", totals["changed"], totals["removed"])
        if not self._stopped and legacy_index.present(self.index.db) and self._complete():
            legacy_index.complete(self.index.db, ACCOUNT_KINDS)

    async def _run(self) -> None:
        while not self._stopped:
            try:
                await in_thread(self.work)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.last_error = "SEARCH_INDEX_FAILED"
                logger.warning("A pass of the search index failed code=%s", error_code(e))
                await asyncio.sleep(FAILED_WAIT_SECONDS)
            self._wake.clear()
            if self._queue or self._compare_all or self._stopped:
                continue
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=RUN_WAIT_SECONDS if self._runs_active() else IDLE_WAIT_SECONDS)
            except asyncio.TimeoutError:
                pass

    async def idle(self, timeout: float = 30.0) -> bool:
        """True once nothing is queued and nothing is left to embed (tests)."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self._queue and not self._compare_all and self.phase in ("idle", "paused") and (self.paused or not await in_thread(self.index.waiting_in_all)):
                return True
            await asyncio.sleep(0.05)
        return False

    def status(self) -> dict:
        counts = self.index.counts()
        rate = self._items_embedded / self._embed_seconds * 60 if self._embed_seconds else None
        progress = dict(self.progress) if self.progress is not None else None
        if progress is not None:
            left = max(0, progress["total"] - progress["done"])
            progress.update(ratePerMinute=round(rate) if rate else None, etaSeconds=round(left / rate * 60) if rate else None)
        return {
            "phase": self.phase,
            "pausedBy": sorted(self.paused),
            "chunks": {
                "indexed": sum(c["indexed"] for c in counts.values()),
                "total": sum(c["total"] for c in counts.values()),
                "byKind": counts,
            },
            "model": self._model(),
            "progress": progress,
            "lastIndexedAt": self.last_indexed_at,
            "lastError": self.last_error,
            "semantic": self.index.semantic(),
            "offline": self.index.models.offline,
        }

    def _model(self) -> Optional[dict]:
        spec = self.index.models.spec(self.index.models.local())
        return {"id": spec.id, "dims": spec.dims, "ready": self.index.ready} if spec else None
