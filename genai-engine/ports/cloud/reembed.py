"""The cloud's re-embed (UA-637): an account's vectors moved to its current
embedding model, in the background, on the account's own key.

Run after an embedding key change (the proxy calls `POST /vectors/reembed`).
For every type the account has rows of in another model's collection, the
customer's chunks are read, each item's text put back together from them (the
old chunker overlapped its chunks; the overlap is a literal repeat, so the
longest suffix-prefix match stitches the text exactly), cut by the one chunker
(graph.chunker) and embedded on the account's model (graph.embedder), then
written to the model's collection with its metadata, and its rows in the old
collection go. The collections are shared by every customer on the cluster, so
only the account's rows ever go.

A row goes from the old collection only when the run has read it and its text is
on the new model. The pipeline can still write there during the run, so an item's
rows are read right before it is embedded, again before it is written, and a third
time before they go: a row that isn't the one that moved stays. What stayed or
came meanwhile moves in a second pass, or in the next run: a row that a run wrote
says what it was made from (MOVED_FROM), and an item of which that old collection
holds something else is written over, for that came later. Of an item that is in
two old collections, the first to move stays.
When rows are left after that, the run ends failed (ROWS_LEFT) and the next one
goes on. A row that names no item can't be moved: it stays, and the run ends
failed (ROW_WITHOUT_ITEM).

What the pipeline or a Mac wrote to the model's own collections is left alone,
however it was chunked, and the item's old rows go: its vectors already compare
with the model's, and embedding it again would be paid for on every run. So a run
is done for the account whose rows it moved, and says nothing of another account's.

An instructions collection holds parts too (ports.cloud.vectors): each of the
two moves by itself, and only its own rows go. The rows of a `parts_…`
collection move to the new model's instructions collection.

Notes don't move: no app has any. Their rows stay where they are until the
account's vectors are deleted (routes/notes.py, every collection of every model).

Chats move only while the account indexes its chats (CustomerPreferences.indexChats),
read here, by the run itself, because every way to start one ends here, and again before
each item: turned off in the middle, the run stops there. Otherwise their vectors stay
where they are: nothing of a chat is embedded or written, and nothing is deleted. When the
preference can't be read the rest moves and the run ends failed (CHAT_PREFERENCE_UNREADABLE),
never done: the chats are still on the old model.

Resumable: an item already on the new model is skipped, so a run cut short
picks up where it was. That is asked before each text is paid for and again
before it is written: what a Mac or the pipeline stored meanwhile is newer, and
an item deleted meanwhile stays deleted. Whether the new collection can be made
and takes the vectors is asked before the first of them is paid for. A kind that
fails doesn't stop the others; the run then ends failed. One run per account at
a time; a second ask while one runs is answered with its status. The cloud never
embeds without the account's own key: without one the run refuses
(EMBEDDING_KEY_MISSING).
"""
import hashlib
import json
import logging
import os
import threading
import time
import traceback
from typing import Callable, Optional

from content_logging import describe_error
from encoding_library.observability import count
from ports.cloud import vectors as cloud_vectors
from ports.cloud.vectors import customer_filter, escape_filter_value, item_field, keyed_filter, shared_collection_name

logger = logging.getLogger(__name__)

READ_BATCH = 1000
# Chunks per embedding call; the account's vendor takes a batch of texts at once.
EMBED_BATCH = 64
# The one type an account opts into.
CHATS = "conversation"
MOVED_TYPES = frozenset(cloud_vectors.GROUP_FIELDS) - {"notes"}
PREFERENCES_TABLE = os.environ.get("CUSTOMER_PREFERENCES_TABLE", "CustomerPreferences")
PREFERENCE_READS = 3
# How often a type's rows are gone through, and an item embedded, when they change meanwhile.
PASSES = 2
ITEM_TRIES = 2
PREFERENCE_RETRY_SECONDS = 1.0
_OUTPUT_FIELDS = ["id", "note_value", "title", "client", "created_at", "version", "category"]
_runs: dict[str, dict] = {}
_lock = threading.Lock()


class NoEmbeddingKey(Exception):
    code = "EMBEDDING_KEY_MISSING"


class NotDone(Exception):
    """The run ends failed, with the class's code."""
    code = "NOT_DONE"


class PreferenceUnreadable(NotDone):
    code = "CHAT_PREFERENCE_UNREADABLE"


class RowsLeft(NotDone):
    code = "ROWS_LEFT"


class RowWithoutItem(NotDone):
    code = "ROW_WITHOUT_ITEM"


def stitch(chunks: list[str]) -> str:
    """The item's text from its chunks in order: a chunk's start that repeats
    the previous chunk's end (the old chunker's overlap) is written once."""
    text = ""
    for chunk in chunks:
        if not text:
            text = chunk
            continue
        longest = 0
        for size in range(min(len(text), len(chunk)), 0, -1):
            if text.endswith(chunk[:size]):
                longest = size
                break
        text += chunk[longest:]
    return text


def _source(name: str, chunks: list[dict]) -> str:
    """The old collection and what an item's rows there say: another hash when its text, or what goes with it, is another."""
    said = [{key: value for key, value in chunk.items() if key != "id"} for chunk in chunks]
    return f"{name}:{hashlib.sha256(json.dumps(said, sort_keys=True, default=str).encode()).hexdigest()}"


def account_embedder(account_id: str, model: str):
    """The account's model on its own key; NoEmbeddingKey without one."""
    from encoding_library.utils.vendor_keys import resolve_embedding_key
    from graph import embedder as engine_embedder

    model_type, model_name = cloud_vectors.model_parts(model)
    key = resolve_embedding_key(account_id, model_type, model_name)
    if key is None or key.platform_key_id is not None:
        raise NoEmbeddingKey(account_id)
    return engine_embedder.VendorEmbedder(model_type, model_name, api_key=key.api_key, batch=EMBED_BATCH)


def indexes_chats(account_id: str) -> bool:
    """Whether the account turned "Index my chats" on, as stored now. PreferenceUnreadable when
    it can't be read in PREFERENCE_READS tries: consent is never assumed, and neither is a no."""
    from graph.credentials import _shared_clients

    for attempt in range(1, PREFERENCE_READS + 1):
        try:
            ddb, _ = _shared_clients()
            item = ddb.Table(PREFERENCES_TABLE).get_item(
                Key={"customerId": account_id}, ProjectionExpression="indexChats", ConsistentRead=True,
            ).get("Item") or {}
            return item.get("indexChats") is True
        except Exception as e:
            logger.warning("The chat indexing preference of %s can't be read (%s, try %d)", account_id, type(e).__name__, attempt)
            if attempt < PREFERENCE_READS:
                time.sleep(PREFERENCE_RETRY_SECONDS)
    raise PreferenceUnreadable(account_id)


def status(account_id: str) -> Optional[dict]:
    with _lock:
        run = _runs.get(account_id)
        return dict(run) if run else None


def start(account_id: str, model: str, *, vectors: Optional[cloud_vectors.ZillizVectors] = None,
          embedder_for: Callable[[str, str], object] = account_embedder, runner=None,
          chats_indexed: Optional[Callable[[str], bool]] = None) -> dict:
    """Starts the account's run unless one is running; the status either way.
    `runner(fn)` runs the job (a daemon thread by default; tests run it inline)."""
    with _lock:
        run = _runs.get(account_id)
        if run and run["state"] == "running":
            return dict(run)
        run = {"state": "running", "model": model, "items": 0, "collections": 0, "startedAt": _now(), "finishedAt": None,
               "error": None}
        _runs[account_id] = run
    job = Reembed(account_id, model, vectors or cloud_vectors.ZillizVectors(), embedder_for, chats_indexed)
    (runner or _in_thread)(lambda: _finish(account_id, job))
    return status(account_id)


def _in_thread(fn):
    threading.Thread(target=fn, name="reembed", daemon=True).start()


def _finish(account_id: str, job: "Reembed") -> None:
    try:
        job.run()
        outcome = {"state": "done", "items": job.items, "collections": job.collections}
    except NoEmbeddingKey:
        outcome = {"state": "refused", "error": NoEmbeddingKey.code}
    except NotDone as e:
        count("reembed_not_done_total", result=e.code)
        outcome = {"state": "failed", "error": e.code, "items": job.items, "collections": job.collections}
    except Exception as e:
        # The error's text can quote what was embedded.
        logger.error("The re-embed for %s failed: %s\n%s", account_id, describe_error(e), "".join(traceback.format_tb(e.__traceback__)).rstrip())
        outcome = {"state": "failed", "error": type(e).__name__, "items": job.items, "collections": job.collections}
    with _lock:
        _runs[account_id].update(outcome, finishedAt=_now())


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class Reembed:
    def __init__(self, account_id: str, model: str, vectors: cloud_vectors.ZillizVectors, embedder_for,
                 chats_indexed: Optional[Callable[[str], bool]] = None):
        self.account_id = account_id
        self.model = model
        self.vectors = vectors
        self._embedder_for = embedder_for
        self._chats_indexed = chats_indexed or indexes_chats
        self.items = 0
        self.collections = 0

    def run(self) -> None:
        embedder = self._embedder_for(self.account_id, self.model)
        _, model_name = cloud_vectors.model_parts(self.model)
        client = self.vectors._client(self.account_id)
        # By its name, which every collection has: a description can be missing or fail to be read, and what
        # is taken for another model's loses the account's rows at the end.
        others = [c for c in self.vectors.collections(self.account_id)
                  if c["type"] in MOVED_TYPES and c["name"] != shared_collection_name(c["type"], model_name)]
        # Parts collections last: a part that is in an instructions collection too is newer there.
        others.sort(key=lambda c: c["type"] == cloud_vectors.PARTS)
        failure: Optional[Exception] = None
        for collection in others:
            through = True
            for data_type in cloud_vectors.data_types_in(collection["type"]):
                try:
                    through = self._move(client, collection, data_type, embedder) and through
                except Exception as e:
                    logger.warning("The %s of %s in %s didn't move: %s", data_type, self.account_id, collection["name"], describe_error(e))
                    failure, through = failure or e, False
            if through:
                self.collections += 1
        if failure is not None:
            raise failure

    def _may_move(self, collection: dict) -> bool:
        """Whether another item of the collection may be embedded now: always, but for chats."""
        if collection["type"] != CHATS or self._chats_indexed(self.account_id):
            return True
        logger.info("Chats of %s stay in %s: chat indexing is off", self.account_id, collection["name"])
        return False

    def _move(self, client, collection: dict, type_token: str, embedder) -> bool:
        """The account's rows of one data type, out of another model's collection; whether all of them are through."""
        if not self._may_move(collection):
            return False
        # Where the type's rows are on the new model: a part's can be in a `parts_…` collection too.
        homes = [shared_collection_name(home, cloud_vectors.model_parts(self.model)[1])
                 for home in sorted({cloud_vectors.collection_type_of(type_token), type_token})]
        moved: set[str] = set()
        for _ in range(PASSES):
            left, _nameless = self._items(client, collection["name"], type_token)
            if not left:
                break
            if not self._pass(client, collection, type_token, homes, left, moved, embedder):
                return False
        left, nameless = self._items(client, collection["name"], type_token)
        if left:
            raise RowsLeft(f"{len(left)} items")
        if nameless:
            raise RowWithoutItem(f"{nameless} rows")
        return True

    def _pass(self, client, collection: dict, type_token: str, homes: list[str], items: dict[str, list[str]],
              moved: set[str], embedder) -> bool:
        """Moves the items (their rows' ids in the old collection) that aren't on the new model, and deletes
        the rows of all that are; False when the account no longer lets its chats move. `moved` gets each item it writes."""
        from encoding_library.utils.model_registry import EMBEDDING_MODEL_DIMENSIONS
        from graph import chunker

        name = collection["name"]
        # The items somebody else wrote there.
        theirs = {item for home in homes if client.has_collection(home)
                  for item in self._items(client, home, type_token, unless=cloud_vectors.MOVED_FROM)[0]}
        dim = EMBEDDING_MODEL_DIMENSIONS.get(cloud_vectors.model_parts(self.model))
        if dim and items.keys() - theirs:
            self.vectors.ensure_collection(client, type_token, self.model, dim, embedder.model_revision, chunker.PARAMS)
        # The rows that are through, by id: as they were read, or None for any of that id.
        through: dict[str, Optional[dict]] = {}
        for item, ids in items.items():
            if item in theirs:
                through.update(dict.fromkeys(ids))
            else:
                if not self._may_move(collection):
                    return False
                through.update(self._move_item(client, name, type_token, homes, item, moved, embedder))
            if len(through) >= cloud_vectors.DELETE_KEYS_PER_CALL:
                self._delete_through(client, name, type_token, through)
                through = {}
        self._delete_through(client, name, type_token, through)
        return True

    def _move_item(self, client, name: str, type_token: str, homes: list[str], item: str, moved: set[str],
                   embedder) -> dict[str, dict]:
        """The item's rows that are through, by id: none when it was deleted meanwhile, or kept changing."""
        from graph import chunker

        rows = self._rows_of(client, name, type_token, [item])
        for _ in range(ITEM_TRIES):
            chunks = sorted(rows.values(), key=lambda c: cloud_vectors.chunk_number(c["id"], item))
            source = _source(name, chunks)
            if not rows or self._on_the_model(client, homes, type_token, item, source):
                return rows
            first = chunks[0]
            meta = {"title": first.get("title"), "client": first.get("client"), "createdAt": first.get("created_at"),
                    "version": first.get("version"), "category": first.get("category"),
                    "parent": first.get("conversation_key")}
            pieces = chunker.chunk_item(item, stitch([c["note_value"] for c in chunks]))
            vectors = embedder.embed([p["text"] for p in pieces]) if pieces else []
            read, rows = rows, self._rows_of(client, name, type_token, [item])
            if rows != read:
                continue
            if self._on_the_model(client, homes, type_token, item, source):
                return rows
            if pieces:
                self.vectors.upsert(self.model, [{"id": p["id"], "item_id": item, "chunk": p["chunk"], "data_type": type_token,
                                                  "text": p["text"], "metadata": meta, "vector": v} for p, v in zip(pieces, vectors)],
                                    model_revision=embedder.model_revision, chunk_params=chunker.PARAMS, account_id=self.account_id,
                                    moved_from=source)
            if item not in moved:
                self.items += 1
            moved.add(item)
            return rows
        return {}

    def _on_the_model(self, client, homes: list[str], type_token: str, item: str, source: str) -> bool:
        """Whether the new model has the item, but not when all it has was moved from another text in the same old collection."""
        found = {row.get(cloud_vectors.MOVED_FROM) for home in homes if client.has_collection(home)
                 for row in client.query(collection_name=home, filter=keyed_filter(self.account_id, item_field(type_token), [item]),
                                         output_fields=["id", cloud_vectors.MOVED_FROM], consistency_level="Strong")}
        collection = source.rpartition(":")[0]
        return any(mark is None or mark == source or mark.rpartition(":")[0] != collection for mark in found)

    def _delete_through(self, client, name: str, type_token: str, through: dict[str, Optional[dict]]) -> None:
        """Deletes these rows, except one that isn't what moved any more: an id is used again for an item's next text."""
        same = [row_id for row_id, row in through.items() if row is None]
        read = [row_id for row_id, row in through.items() if row is not None]
        for start in range(0, len(read), cloud_vectors.DELETE_KEYS_PER_CALL):
            now = self._rows_of(client, name, type_token, read[start:start + cloud_vectors.DELETE_KEYS_PER_CALL], "id")
            same += [row_id for row_id, row in now.items() if row == through[row_id]]
        self.vectors._delete_keys(client, name, self.account_id, "id", same)

    def _rows_of(self, client, name: str, type_token: str, keys: list[str], field: Optional[str] = None) -> dict[str, dict]:
        """The account's rows of one data type with these keys, by id."""
        key_field = item_field(type_token)
        wanted = {*_OUTPUT_FIELDS, key_field, *(["conversation_key"] if key_field == "message_key" else [])}
        rows = client.query(collection_name=name, filter=keyed_filter(self.account_id, field or key_field, keys),
                            output_fields=sorted(wanted), consistency_level="Strong")
        return {row["id"]: {k: row.get(k) for k in wanted} for row in rows}

    def _items(self, client, name: str, type_token: str, unless: Optional[str] = None) -> tuple[dict[str, list[str]], int]:
        """The ids of the account's rows of one data type in a collection, but for those with the field `unless`, by item, and how
        many rows name none."""
        items: dict[str, list[str]] = {}
        nameless = 0
        field = item_field(type_token)
        kind = cloud_vectors.rows_of(cloud_vectors.collection_data_type(name), type_token)
        for row in self._rows(client, name, kind, ["id", field, *([unless] if unless else [])]):
            if unless and row.get(unless):
                continue
            if row.get(field):
                items.setdefault(str(row[field]), []).append(row["id"])
            else:
                nameless += 1
        return items, nameless

    def _rows(self, client, name: str, kind: Optional[str], fields: list[str]):
        # From id to id: Milvus takes no offset beyond 16,384 rows, the tenant guard of a platform cluster has no
        # iterator, and pymilvus's never asks for a strong read, without which the newest rows could be missed.
        # The flag keeps a batch from passing over a smaller id, so one can be short before the last.
        after = ""
        while True:
            conditions = [c for c in (kind, f'id > "{escape_filter_value(after)}"') if c]
            batch = client.query(collection_name=name, filter=customer_filter(self.account_id, " and ".join(conditions)),
                                 output_fields=fields, limit=READ_BATCH, consistency_level="Strong", reduce_stop_for_best=True)
            if not batch:
                return
            yield from batch
            after = max(row["id"] for row in batch)
