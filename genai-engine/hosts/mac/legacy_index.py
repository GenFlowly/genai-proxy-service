"""The search index of the engines before encoding_library: read by its words
until the library's index holds the same items, then gone.

An update starts the engine on a file that has only the old tables. The new
index is built beside them in the background (hosts/mac/search.py), and until
a kind is complete there a search also looks here. The accounts' kinds are
complete when every row of the store is indexed, the agent folder's when
Electron has said which documents there are, at the latest with the next start.
Then the tables go, and the file is written anew so that their space comes back.
"""
import json
import logging
import os
import re
import shutil
import uuid
from typing import Iterable, Optional, Sequence

from encoding_library.core.types import ChunkRef, Hit

from hosts.mac.db import ERASE_DUE
from hosts.mac.rag import ACCOUNT_KINDS, KINDS

logger = logging.getLogger(__name__)

DOCS = "search_docs"
CHUNKS = "search_chunks"
WORDS = "search_fts"
IDENTIFIERS = "search_trigram"
COLLECTIONS = "vector_collections"
# Its tables with account rows, and the key below the account: a partition that is moved or removed takes them along.
ACCOUNT_TABLES = {DOCS: "doc_id", CHUNKS: "id"}
# They hold a deleted chunk's words until its statement merged them (hosts/mac/cleanup.py erase).
MERGE_WORDS = {WORDS: f"INSERT INTO {WORDS} ({WORDS}) VALUES ('optimize')",
               IDENTIFIERS: f"INSERT INTO {IDENTIFIERS} ({IDENTIFIERS}) VALUES ('optimize')"}
META_COMPLETE = "search_rebuilt"
# Both indexes and the copy that VACUUM writes have to fit beside the file.
ROOM = 2

_KINDS = {"conversation": "message"}
_BY_WORDS = """
SELECT c.kind, c.doc_id, c.chunk, c.scope, c.parent, c.text, c.created_at, d.meta FROM search_fts f
JOIN search_chunks c ON c.rid = f.rowid JOIN search_docs d ON d.account_id = c.account_id AND d.doc_id = c.doc_id
WHERE search_fts MATCH :match AND c.account_id = :account AND c.kind IN (SELECT value FROM json_each(:kinds))
AND (:scopes IS NULL OR c.scope IS NULL OR c.scope IN (SELECT value FROM json_each(:scopes)))
AND (:parents IS NULL OR c.parent IN (SELECT value FROM json_each(:parents)))
ORDER BY bm25(search_fts), c.rid LIMIT :most"""
_BY_SUBSTRINGS = """
SELECT c.kind, c.doc_id, c.chunk, c.scope, c.parent, c.text, c.created_at, d.meta FROM search_trigram f
JOIN search_chunks c ON c.rid = f.rowid JOIN search_docs d ON d.account_id = c.account_id AND d.doc_id = c.doc_id
WHERE search_trigram MATCH :match AND c.account_id = :account AND c.kind IN (SELECT value FROM json_each(:kinds))
AND (:scopes IS NULL OR c.scope IS NULL OR c.scope IN (SELECT value FROM json_each(:scopes)))
AND (:parents IS NULL OR c.parent IN (SELECT value FROM json_each(:parents)))
ORDER BY bm25(search_trigram), c.rid LIMIT :most"""
REPLIES = ("SELECT pk FROM items WHERE account_id = ? AND tbl = 'Message'"
           " AND json_extract(body, '$.previousMessageId') = ?")


def _vector_tables(conn) -> list[str]:
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (COLLECTIONS,)).fetchone() is None:
        return []
    return [r[0] for r in conn.execute("SELECT table_name FROM vector_collections").fetchall()]


def account_tables(conn) -> list[str]:
    """The tables with account rows that are still in the file."""
    return [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)",
                                       (DOCS, CHUNKS)).fetchall()]


def key_of(table: str) -> Optional[str]:
    """The key column below the account of one of these tables, None of any other."""
    return ACCOUNT_TABLES.get(table)


def present(db) -> bool:
    return db.conn().execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (DOCS,)).fetchone() is not None


def _done(db) -> set[str]:
    return set(json.loads(db.meta(META_COMPLETE) or "[]"))


def open_index(db) -> None:
    """At the engine's start, before the first search."""
    if not present(db):
        drop(db)
        return
    _drop_vectors(db)
    if set(ACCOUNT_KINDS) <= _done(db):
        drop(db)
    elif shutil.disk_usage(os.path.dirname(db.path)).free < ROOM * os.path.getsize(db.path):
        logger.warning("The disk has no room for two search indexes: the earlier one goes first")
        drop(db)


def _drop_vectors(db) -> None:
    """Its vectors answer nothing any more: it is read by its words."""
    def remove(conn):
        for name in _vector_tables(conn):
            conn.execute(f'DROP TABLE IF EXISTS "{name}"')
        conn.execute(f"DROP TABLE IF EXISTS {COLLECTIONS}")

    db.write(remove)


def forget(db, partition: str, kind: str, key: str) -> None:
    """An item that was deleted: its text leaves these tables too."""
    if not present(db):
        return
    asked = (partition, f"{_KINDS.get(kind, kind)}:{key}")

    def remove(conn):
        # Their trigger takes the words out of both word tables.
        conn.execute("DELETE FROM search_chunks WHERE account_id = ? AND doc_id = ?", asked)
        conn.execute("DELETE FROM search_docs WHERE account_id = ? AND doc_id = ?", asked)

    db.write(remove)


def keys(db, partition: str, kind: str) -> set[str]:
    if not present(db):
        return set()
    rows = db.conn().execute("SELECT doc_id FROM search_docs WHERE account_id = ? AND kind = ?",
                             (partition, _KINDS.get(kind, kind))).fetchall()
    return {doc_id.split(":", 1)[1] for (doc_id,) in rows}


def complete(db, kinds: Iterable[str]) -> None:
    """These kinds are in the library's index. After the last one the old tables go."""
    if not present(db):
        return
    done = _done(db) | set(kinds)
    db.set_meta(META_COMPLETE, json.dumps(sorted(done)))
    if done >= set(KINDS):
        drop(db)


def drop(db) -> None:
    conn = db.conn()
    names = [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?, ?)",
        (DOCS, CHUNKS, WORDS, IDENTIFIERS, COLLECTIONS)).fetchall()]
    if not names:
        return

    def remove(conn):
        for name in dict.fromkeys([*_vector_tables(conn), *names]):
            conn.execute(f'DROP TABLE IF EXISTS "{name}"')
        conn.execute("DELETE FROM engine_meta WHERE key IN (?, 'search_schema')", (META_COMPLETE,))
        if DOCS in names:
            conn.execute("INSERT OR REPLACE INTO engine_meta (key, value) VALUES (?, ?)", (ERASE_DUE, uuid.uuid4().hex))

    db.write(remove)
    if DOCS in names:
        logger.info("The earlier search index is gone")


def merge_words(db) -> None:
    """The words of deleted chunks leave their tables."""
    if present(db):
        for merge in MERGE_WORDS.values():
            db.conn().execute(merge)


def _words(query: str) -> list[str]:
    return [w for w in (re.sub(r'["*]', "", word).strip() for word in query.split()) if w]


def _all_words(query: str) -> str:
    """Each word quoted, all required, the last one a prefix."""
    words = _words(query)
    return " ".join(f'"{w}"*' if i == len(words) - 1 else f'"{w}"' for i, w in enumerate(words))


def _substrings(query: str) -> str:
    return " ".join(f'"{w}"' for w in _words(query) if len(w) >= 3)


def find(index, query: str, partition: str, *, kinds: Sequence[str], scopes: Optional[Sequence] = None,
         parents: Optional[Sequence[str]] = None, limit: int) -> list[Hit]:
    """What the old index finds by words in kinds that are not complete in the new one, without what is there already."""
    db = index.db
    if limit < 1 or not present(db):
        return []
    done = _done(db)
    left = [kind for kind in kinds if kind not in done]
    if not left:
        return []
    asked = {"account": partition, "kinds": json.dumps([_KINDS.get(kind, kind) for kind in left]),
             "scopes": None if scopes is None else json.dumps([scope for scope in scopes if scope is not None]),
             "parents": None if parents is None else json.dumps(list(parents)), "most": limit}
    names = {_KINDS.get(kind, kind): kind for kind in left}
    hits: dict[tuple, Hit] = {}
    for statement, match in ((_BY_WORDS, _all_words(query)), (_BY_SUBSTRINGS, _substrings(query))):
        if not match:
            continue
        rows = db.conn().execute(statement, {**asked, "match": match}).fetchall()
        for old_kind, doc_id, n, scope, parent, text, created_at, meta in rows:
            ref = ChunkRef(partition, names[old_kind], doc_id.split(":", 1)[1], n)
            if (ref.key, n) in hits or _is_new(index, ref):
                continue
            hits[(ref.key, n)] = Hit(ref=ref, text=text, scope=scope, parent=parent, created_at=created_at,
                                     meta=json.loads(meta), keyword_rank=len(hits) + 1)
    return list(hits.values())[:limit]


def _is_new(index, ref: ChunkRef) -> bool:
    """Whether the new index has the item. A question is there under the id of its reply."""
    keys = [ref.key]
    if ref.kind == "conversation":
        keys += [r[0] for r in index.db.conn().execute(REPLIES, (ref.partition, ref.key)).fetchall()]
    return any(index.rag.text.version(ref.partition, ref.kind, key) is not None for key in keys)
