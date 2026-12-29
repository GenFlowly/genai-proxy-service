"""The account's embedding model on this Mac, and its vectors in the account's
own vector DB (UA-637, I-9 rules 29-31).

After every pull of the signed-in account (the sync client's applier hook)
and whenever an embedding key is stored or removed on this Mac, the sidecar
asks the proxy which model the account embeds with
(`GET /api/v1/sync/embedding-model`: the vendor of the account's embedding
key and its chosen model). When this Mac's vault holds that vendor's key, the
signed-in partition's chunks are embedded on that model through the gateway
(hosts/mac/search.py, `set_account_embedder`) and every vector it makes is
pushed to the proxy (`POST /api/v1/sync/vectors`, relayed into the account's
Zilliz), a budgeted batch per pass, each row marked once the cloud has it;
documents that left the index are deleted there too (`.../vectors/delete`).
Without an embedding key the partition stays on granite and nothing leaves.

What never leaves: the agent-data partition (imported CLI history and notes)
and This Mac's own partition, which are never the signed-in account's; they
have no account model and stay on granite. The Mac pulls no vectors the
cloud made for web or iPhone content: it embeds pulled content itself on the
same model and chunker, and its push replaces the item's chunks in the
cloud, so an item embedded on both sides is stored once.

A model switch (a key appears or goes) is a background re-embed on this Mac:
the partition's rows in the old model's table go, and its chunks are pending
again for the indexer, which embeds them within its usual budgets; progress
shows in the search index status like any other embedding.
"""
import asyncio
import json
import logging
from typing import Optional

from hosts.mac import keys as vault_keys
from hosts.mac import search
from hosts.mac.config import env_int
from hosts.mac.sync import wire
from hosts.mac.threads import in_thread

logger = logging.getLogger(__name__)

MODEL_PATH = "/api/v1/sync/embedding-model"
PUSH_PATH = "/api/v1/sync/vectors"
DELETE_PATH = "/api/v1/sync/vectors/delete"
META_MODEL = "account_embedding_model:{partition}"
PUSH_ROWS_PER_CALL = env_int("ENGINE_VECTOR_PUSH_ROWS", 100)
PUSH_ROWS_PER_PASS = env_int("ENGINE_VECTOR_PUSH_PASS_ROWS", 500)
DELETE_ITEMS_PER_CALL = env_int("ENGINE_VECTOR_DELETE_ITEMS", 200)
# The index kinds that go to the account's vector DB, as the cloud names their data types. Imported
# turns and notes (agent-data) are not here and never are.
DATA_TYPES = {"message": "conversation", "memory": "memory", "instruction": "instructions", "part": "parts"}


def register(client, index: Optional[search.SearchIndex] = None) -> "VectorSync":
    """Hooks the model check and the push on the sync client's pull pages, the
    index's removals and this Mac's embedding key changes."""
    sync = VectorSync(client, index or search.index())
    client.appliers.append(sync.page_applied)
    sync.index.removed_listeners.append(sync.doc_removed)
    vault_keys.embedding_key_listeners.append(sync.keys_changed)
    return sync


def item_id_of(doc_id: str) -> str:
    return doc_id.split(":", 1)[1] if ":" in doc_id else doc_id


class VectorSync:
    def __init__(self, client, index: search.SearchIndex):
        self._client = client
        self.index = index
        self._task: Optional[asyncio.Task] = None
        self._again = False
        self.last_push: Optional[dict] = None

    # --- triggers ----------------------------------------------------------------------
    def page_applied(self, partition: str, page: dict) -> None:
        if page.get("hasMore"):
            return
        self._schedule(partition)

    def keys_changed(self, partition: str) -> None:
        if partition == self._client.partition():
            self._schedule(partition)

    def doc_removed(self, account_id: str, doc_ids: list[str]) -> None:
        """A document of the signed-in partition left the index: its cloud rows go on the next pass."""
        if account_id != self._client.partition() or account_id not in self.index.account_embedders:
            return
        items = [item_id_of(d) for d in doc_ids if d.split(":", 1)[0] in DATA_TYPES]
        if not items:
            return

        def queue(conn):
            conn.executemany("INSERT OR IGNORE INTO vector_deletes (account_id, item_id) VALUES (?, ?)",
                             [(account_id, item) for item in items])

        self.index.db.write(queue)

    def _schedule(self, partition: str) -> None:
        if self._task is not None:
            self._again = True
            return
        self._task = self._client.spawn(self._pass(partition), partition)
        self._task.add_done_callback(self._done)

    def _done(self, task: asyncio.Task) -> None:
        self._task = None
        if not task.cancelled() and task.exception() is not None:
            logger.warning("The vectors pass failed", exc_info=task.exception())
        if self._again:
            self._again = False
            partition = self._client.partition()
            if partition:
                self._schedule(partition)

    # --- one pass -------------------------------------------------------------------------
    async def _pass(self, partition: str) -> None:
        client_wire: Optional[wire.Wire] = getattr(self._client, "_wire", None)
        if client_wire is None or self._client.partition() != partition:
            return
        model = await self._resolve(partition, client_wire)
        embedder = await in_thread(self._apply_model, partition, model)
        if embedder is None:
            return
        await self._delete_gone(partition, client_wire, model)
        await self._push(partition, client_wire, embedder)

    async def _resolve(self, partition: str, client_wire: wire.Wire) -> Optional[str]:
        """The account's model from the proxy; the last answer when it can't be asked."""
        key = META_MODEL.format(partition=partition)
        try:
            reply = await client_wire._call("GET", MODEL_PATH)
        except wire.Unreachable:
            reply = None
        if reply is not None and reply.status == 200 and isinstance(reply.body, dict):
            model = reply.body.get("model")
            model = model if isinstance(model, str) and model else None
            await in_thread(self.index.db.set_meta, key, model or "")
            return model
        if reply is not None:
            logger.info("The account's embedding model was not answered status=%s code=%s", reply.status, reply.code)
        stored = await in_thread(self.index.db.meta, key)
        return stored or None

    def _apply_model(self, partition: str, model: Optional[str]):
        """The partition's embedder: the account's vendor model when this Mac holds the vendor's key, else granite."""
        from graph import embedder as engine_embedder

        parts = engine_embedder.split_model_id(model)
        embedder = None
        if parts is not None and vault_keys.has(partition, "embedding", parts[0]):
            current = self.index.account_embedders.get(partition)
            embedder = current if getattr(current, "model_id", None) == model else engine_embedder.for_account(model)
        elif parts is not None:
            logger.info("The account embeds on %s but this Mac has no %s key; granite stays", model, parts[0])
        search.set_account_embedder(partition, embedder)
        return embedder

    async def _delete_gone(self, partition: str, client_wire: wire.Wire, model: str) -> None:
        while True:
            items = await in_thread(self._queued_deletes, partition, DELETE_ITEMS_PER_CALL)
            if not items:
                return
            reply = await client_wire._call("POST", DELETE_PATH, json.dumps({"model": model, "itemIds": items}))
            if reply.status != 200:
                logger.info("vectors: delete refused status=%s code=%s", reply.status, reply.code)
                return
            await in_thread(self._unqueue_deletes, partition, items)

    def _queued_deletes(self, partition: str, limit: int) -> list[str]:
        rows = self.index.db.conn().execute("SELECT item_id FROM vector_deletes WHERE account_id = ? ORDER BY item_id LIMIT ?",
                                            (partition, limit)).fetchall()
        return [r[0] for r in rows]

    def _unqueue_deletes(self, partition: str, items: list[str]) -> None:
        self.index.db.write(lambda conn: conn.executemany("DELETE FROM vector_deletes WHERE account_id = ? AND item_id = ?",
                                                          [(partition, item) for item in items]))

    async def _push(self, partition: str, client_wire: wire.Wire, embedder) -> None:
        from graph import chunker

        model = embedder.model_id
        pushed = 0
        while pushed < PUSH_ROWS_PER_PASS:
            rows = await in_thread(self._rows_to_push, partition, model,
                                           min(PUSH_ROWS_PER_CALL, PUSH_ROWS_PER_PASS - pushed))
            if not rows:
                break
            body = {"model": model, "modelRevision": embedder.model_revision, "chunkParams": chunker.PARAMS, "rows": rows}
            reply = await client_wire._call("POST", PUSH_PATH, json.dumps(body, separators=(",", ":"), default=str))
            if reply.status != 200:
                # Whatever the refusal (a stale collection, another model, no vector DB, the proxy down), the
                # rows stay unpushed and the next pass, after the model is resolved again, tries them.
                logger.info("vectors: push refused status=%s code=%s rows=%s", reply.status, reply.code, len(rows))
                break
            await in_thread(self.index.vectors.mark_pushed, model, account_id=partition, ids=[r["id"] for r in rows])
            pushed += len(rows)
        left = await in_thread(self.index.vectors.unpushed_count, model, account_id=partition)
        self.last_push = {"model": model, "pushed": pushed, "left": left}
        if pushed or left:
            logger.info("vectors: pushed=%d left=%d model=%s", pushed, left, model)

    def _rows_to_push(self, partition: str, model: str, limit: int) -> list[dict]:
        """Unpushed vectors of the kinds that leave, with their chunk text and document facts. A document's chunks may
        go in several calls: each says how many there are (`chunks`), so the cloud can tell what an earlier, longer text left."""
        conn = self.index.db.conn()
        out = []
        for row in self.index.vectors.unpushed(model, account_id=partition, limit=limit, data_types=list(DATA_TYPES)):
            chunk = conn.execute("SELECT c.text, c.kind, c.created_at, c.parent, c.scope, d.chunks FROM search_chunks c"
                                 " LEFT JOIN search_docs d ON d.account_id = c.account_id AND d.doc_id = c.doc_id"
                                 " WHERE c.account_id = ? AND c.id = ?", (partition, row["id"])).fetchone()
            if chunk is None:
                # The chunk was rewritten since; its new row is unpushed on its own.
                self.index.vectors.mark_pushed(model, account_id=partition, ids=[row["id"]])
                continue
            meta = self.index.doc_meta(partition, row["item_id"]) or {}
            out.append({
                "id": row["id"], "itemId": item_id_of(row["item_id"]), "chunk": row["chunk"],
                **({"chunks": chunk[5]} if chunk[5] is not None else {}), "dataType": DATA_TYPES[chunk[1]],
                "text": chunk[0], "vector": row["vector"],
                "metadata": {"parent": chunk[3], "scope": chunk[4], "createdAt": chunk[2], "version": meta.get("version"),
                             "title": meta.get("title")},
            })
        return out
