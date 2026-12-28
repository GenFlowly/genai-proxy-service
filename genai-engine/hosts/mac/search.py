"""Search on the Mac (I-9 rules 29 and 31): one index over everything the
sidecar holds as text, answered by words and by meaning, fused by
reciprocal rank.

Documents come from two places:

* The rows of the one store: Chat and Build messages, instructions, parts and
  memories, read through the storage port. Every write through the port
  reaches `item_changed` (SqliteStorage calls its listeners), so a row is
  indexed moments after it is written; `item_changed` is also there for any
  module that writes around the port. `register_source` adds a table.
* The agent-data folder (imported CLI history and notes): Electron reads the
  folder and sends its turns and notes to /engine/search/documents. They
  belong to no account (partition `agent-data`), are searched under every
  partition of this Mac and are never synced.

A document is cut by the engine's one chunker (graph/chunker.py) into
`<doc id>#<n>` chunks, kept in `search_chunks` with an FTS5 word index
(unicode61, `_` a token character) and an FTS5 trigram index over the
identifiers in each chunk, as desktop-app/src/search/chunks.ts did. The
chunks' vectors are in the vectors port's table for the embedding model; a
background pass makes them, newest first, and stands still while Electron
says the Mac is on battery or a coding job runs.

The model follows the account (I-9 rule 30): granite, the Mac's own model,
for every partition, until the sidecar sets an account's vendor model
(`set_account_embedder`, hosts/mac/sync/vectors.py) because the account has
an embedding key; the agent-data partition and This Mac's stay on granite.
A chunk remembers the model it was embedded with, so a partition whose model
changed is simply pending again and re-embedded in the background, resumable
at any point; its rows in the old model's table go at the switch.

Keyword search works as soon as a document is chunked; vectors join as they
are made. Every search says which it was ('semantic' or 'keyword').
"""
import asyncio
import hashlib
import json
import logging
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Iterable, Optional

from graph.fusion import reciprocal_rank_fusion  # noqa: F401  (the Mac's fusion is the engine's)
from hosts.mac.config import env_int

logger = logging.getLogger(__name__)

AGENT_DATA = "agent-data"
KINDS = ("message", "instruction", "part", "memory", "turn", "note")
AGENT_DATA_KINDS = ("turn", "note")
CANDIDATES = 50
MAX_HITS = 200
SNIPPET_CHARS = 160
EMBED_WRITE_BATCH = 16
# Chunks one background pass embeds before the loop looks around again, and how many of them a vendor model may take.
EMBED_PASS_CHUNKS = env_int("ENGINE_EMBED_PASS_CHUNKS", 256)
VENDOR_EMBED_PASS_CHUNKS = env_int("ENGINE_VENDOR_EMBED_PASS_CHUNKS", 64)
PAUSE_REASONS = ("battery", "job", "user")
_SCHEMA_KEY = "search_schema"
_SCHEMA_VERSION = 1

_SCHEMA = """
CREATE TABLE IF NOT EXISTS search_docs (
    account_id TEXT NOT NULL,
    doc_id     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    hash       TEXT NOT NULL,
    chunks     INTEGER NOT NULL,
    scope      TEXT,
    parent     TEXT,
    meta       TEXT NOT NULL CHECK (json_valid(meta)),
    created_at TEXT,
    indexed_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, doc_id)
);
CREATE INDEX IF NOT EXISTS search_docs_by_kind ON search_docs (account_id, kind);
CREATE TABLE IF NOT EXISTS search_chunks (
    rid        INTEGER PRIMARY KEY,
    account_id TEXT NOT NULL,
    id         TEXT NOT NULL,
    doc_id     TEXT NOT NULL,
    kind       TEXT NOT NULL,
    chunk      INTEGER NOT NULL,
    scope      TEXT,
    parent     TEXT,
    text       TEXT NOT NULL,
    idents     TEXT NOT NULL,
    created_at TEXT,
    embedded   TEXT,
    UNIQUE (account_id, id)
);
CREATE INDEX IF NOT EXISTS search_chunks_by_doc ON search_chunks (account_id, doc_id);
CREATE INDEX IF NOT EXISTS search_chunks_by_embedded ON search_chunks (embedded, created_at);
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    text, content='search_chunks', content_rowid='rid', tokenize="unicode61 tokenchars '_'");
CREATE VIRTUAL TABLE IF NOT EXISTS search_trigram USING fts5(
    idents, content='search_chunks', content_rowid='rid', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS search_chunks_ai AFTER INSERT ON search_chunks BEGIN
    INSERT INTO search_fts (rowid, text) VALUES (new.rid, new.text);
    INSERT INTO search_trigram (rowid, idents) VALUES (new.rid, new.idents);
END;
CREATE TRIGGER IF NOT EXISTS search_chunks_ad AFTER DELETE ON search_chunks BEGIN
    INSERT INTO search_fts (search_fts, rowid, text) VALUES ('delete', old.rid, old.text);
    INSERT INTO search_trigram (search_trigram, rowid, idents) VALUES ('delete', old.rid, old.idents);
END;
CREATE TRIGGER IF NOT EXISTS search_chunks_au AFTER UPDATE OF text, idents ON search_chunks BEGIN
    INSERT INTO search_fts (search_fts, rowid, text) VALUES ('delete', old.rid, old.text);
    INSERT INTO search_trigram (search_trigram, rowid, idents) VALUES ('delete', old.rid, old.idents);
    INSERT INTO search_fts (rowid, text) VALUES (new.rid, new.text);
    INSERT INTO search_trigram (rowid, idents) VALUES (new.rid, new.idents);
END;
"""

# These tables hold the words of the chunks, a deleted one's until its statement merged them (hosts.mac.cleanup erase).
MERGE_WORDS = {
    "search_fts": "INSERT INTO search_fts (search_fts) VALUES ('optimize')",
    "search_trigram": "INSERT INTO search_trigram (search_trigram) VALUES ('optimize')",
}

# Tables of this module with account rows, and the key below the account
# (hosts.mac.storage moves and removes them with a partition).
ACCOUNT_TABLES = {"search_docs": "doc_id", "search_chunks": "id"}


def ensure_schema(database) -> None:
    """The index's tables, idempotent. They are derived data, rebuilt from the
    store and the agent-data folder, so they carry their own version."""
    conn = database.conn()
    conn.executescript(_SCHEMA)
    database.set_meta(_SCHEMA_KEY, str(_SCHEMA_VERSION))


# --- text helpers (ported from desktop-app/src/search/chunks.ts, chunker.ts) --

def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def _words(query: str) -> list[str]:
    return [w for w in (re.sub(r'["*]', "", word).strip() for word in query.split()) if w]


def words_query(query: str) -> str:
    """Each word quoted, all required, the last one a prefix."""
    words = _words(query)
    return " ".join(f'"{w}"*' if i == len(words) - 1 else f'"{w}"' for i, w in enumerate(words))


def trigram_query(query: str) -> str:
    """The words of three or more characters, all required, as substrings."""
    return " ".join(f'"{w}"' for w in _words(query) if len(w) >= 3)


_IDENT = re.compile(r"[A-Za-z0-9_$][\w$./:-]*")


def identifiers(text: str, limit: int = 200) -> list[str]:
    """Identifier-like words for the trigram index: names with an underscore or
    an inner capital, file names, paths, words mixing letters and digits."""
    seen: dict[str, None] = {}
    for match in _IDENT.finditer(text):
        word = re.sub(r"^[./:-]+|[./:-]+$", "", match.group(0))
        if len(word) < 4 or len(word) > 120 or word in seen:
            continue
        if ("_" in word or re.search(r"[a-z][A-Z]", word) or re.search(r"[A-Za-z]\.[A-Za-z]", word)
                or "/" in word or (re.search(r"\d", word) and re.search(r"[A-Za-z]", word))):
            seen[word] = None
            if len(seen) >= limit:
                break
    return list(seen)


def snippet(text: str, query: str, window: int = SNIPPET_CHARS) -> str:
    """A window of the text around the first query word, plain."""
    flat = " ".join(text.split())
    lower = flat.lower()
    at = -1
    for word in sorted(_words(query), key=len, reverse=True):
        found = lower.find(word.lower())
        if found >= 0 and (at < 0 or found < at):
            at = found
    if at < 0 or len(flat) <= window:
        return flat if len(flat) <= window else flat[:window].rstrip() + "…"
    start = max(0, at - window // 3)
    end = min(len(flat), start + window)
    return ("…" if start > 0 else "") + flat[start:end].strip() + ("…" if end < len(flat) else "")


# --- documents from the store's rows ------------------------------------------

@dataclass(frozen=True)
class Doc:
    doc_id: str
    kind: str
    text: str
    created_at: Optional[str] = None
    scope: Optional[str] = None
    parent: Optional[str] = None
    meta: dict = field(default_factory=dict)
    note: bool = False


def _body(row: dict) -> dict:
    snapshot = row.get("snapshot")
    return {**row, **snapshot} if isinstance(snapshot, dict) else row


def _joined(*parts) -> str:
    out = []
    for part in parts:
        if isinstance(part, (list, tuple)):
            part = " ".join(str(p) for p in part if p)
        if isinstance(part, str) and part.strip():
            out.append(part.strip())
    return "\n\n".join(out)


def _deleted(row: dict) -> bool:
    return bool(row.get("is_delete") or row.get("deletedAt") or row.get("archivedAt") or row.get("archived"))


def _message_doc(row: dict) -> Optional[Doc]:
    if _deleted(row) or row.get("testRun"):
        return None
    message_id, conversation_id = row.get("messageId"), row.get("conversationId")
    if not message_id or not conversation_id:
        return None
    return Doc(f"message:{message_id}", "message", row.get("text") or "", row.get("createdAt"),
               parent=conversation_id, meta={"messageId": message_id, "role": row.get("role")})


def _instruction_doc(row: dict) -> Optional[Doc]:
    body = _body(row)
    instruction_id = body.get("instructionId") or body.get("id")
    if not instruction_id or _deleted(body):
        return None
    blocks = body.get("blocks") if isinstance(body.get("blocks"), list) else []
    block_text = [b.get("text") for b in blocks if isinstance(b, dict) and isinstance(b.get("text"), str)]
    text = _joined(body.get("name"), body.get("instructions") or body.get("text") or block_text,
                   body.get("category"), body.get("tags"))
    return Doc(f"instruction:{instruction_id}", "instruction", text, body.get("createdAt"),
               meta={"id": instruction_id, "version": body.get("version")})


def _part_doc(row: dict) -> Optional[Doc]:
    body = _body(row)
    part_id = body.get("partId") or body.get("id")
    if not part_id or _deleted(body):
        return None
    return Doc(f"part:{part_id}", "part", _joined(body.get("name"), body.get("text")), body.get("createdAt"),
               meta={"id": part_id, "version": body.get("version")})


def _memory_doc(row: dict) -> Optional[Doc]:
    memory_id = row.get("memoryId") or ""
    if not memory_id.startswith("MEM#") or _deleted(row):
        return None
    return Doc(f"memory:{memory_id}", "memory", row.get("text") or "", row.get("createdAt"),
               meta={"memoryId": memory_id})


Extractor = Callable[[dict], Optional[Doc]]

# Table -> how its row becomes a document. The latest version of a versioned
# item is the one indexed: an instruction's or part's id is its document.
_SOURCES: dict[str, Extractor] = {
    "Message": _message_doc,
    "Instructions": _instruction_doc,
    "Parts": _part_doc,
    "CustomerParts": _part_doc,
    "CustomerMemory": _memory_doc,
}
_VERSIONED = {"Instructions", "Parts", "CustomerParts"}


def register_source(table: str, extractor: Extractor, *, versioned: bool = False) -> None:
    """Index another table of the store: `extractor(row)` is its document, or None."""
    _SOURCES[table] = extractor
    if versioned:
        _VERSIONED.add(table)


def indexed_tables() -> list[str]:
    return list(_SOURCES)


# --- the index ----------------------------------------------------------------

@dataclass
class Hit:
    rid: int
    account_id: str
    id: str
    doc_id: str
    kind: str
    chunk: int
    scope: Optional[str]
    parent: Optional[str]
    text: str
    created_at: Optional[str]
    score: float = 0.0
    keyword_rank: Optional[int] = None
    vector_rank: Optional[int] = None
    cosine: Optional[float] = None


_HIT_COLUMNS = "c.rid, c.account_id, c.id, c.doc_id, c.kind, c.chunk, c.scope, c.parent, c.text, c.created_at"


def _hit(row) -> Hit:
    return Hit(*row[:10])


class SearchIndex:
    """The chunks, their word and trigram indexes and their vectors."""

    def __init__(self, database, vectors):
        self.db = database
        self.vectors = vectors
        # Granite, the Mac's own model: every partition's unless the account's model is set for it.
        self.embedder = None
        self.account_embedders: dict[str, object] = {}
        # fn(account_id, doc_ids) after documents leave the index (the sidecar tells the cloud).
        self.removed_listeners: list[Callable[[str, list[str]], None]] = []
        self._lock = threading.Lock()

    # The Mac's own model, granite: what the status page shows as the model.
    @property
    def model(self) -> Optional[str]:
        return getattr(self.embedder, "model_id", None)

    def embedder_for(self, account_id: str):
        return self.account_embedders.get(account_id) or self.embedder

    def model_for(self, account_id: str) -> Optional[str]:
        return getattr(self.embedder_for(account_id), "model_id", None)

    def set_account_embedder(self, account_id: str, embedder) -> bool:
        """The account's model from now on (None: back to granite). True when it
        changed: the partition's rows in the old model's table go, and its
        chunks are pending again until they are embedded on the new one."""
        old = self.model_for(account_id)
        if embedder is None:
            self.account_embedders.pop(account_id, None)
        else:
            self.account_embedders[account_id] = embedder
        new = self.model_for(account_id)
        if old == new:
            return False
        if old is not None:
            self.vectors.delete(old, account_id=account_id)
        logger.info("Search index: %s embeds on %s from now; %d chunks to re-embed", account_id, new,
                    self.pending_count(account_id))
        return True

    def _vector_params(self, embedder):
        from graph import chunker

        return {"model_revision": getattr(embedder, "model_revision", None), "chunk_params": chunker.PARAMS}

    def _accounts(self) -> list[str]:
        return [r[0] for r in self.db.conn().execute("SELECT DISTINCT account_id FROM search_chunks").fetchall()]

    # --- writes --------------------------------------------------------------
    def put(self, account_id: str, doc: Doc, *, of_a_row: bool = False) -> Optional[int]:
        """Indexes a document; None when it is in as it is. An empty one is removed. One read off the store's rows
        (`of_a_row`) isn't indexed once the account has none: it was removed since they were read."""
        from graph import chunker

        text = (doc.text or "").strip()
        if not text:
            self.remove(account_id, [doc.doc_id])
            return 0
        digest = text_hash(json.dumps([doc.kind, text, doc.scope, doc.parent, doc.created_at], ensure_ascii=False))
        conn = self.db.conn()
        row = conn.execute("SELECT hash FROM search_docs WHERE account_id = ? AND doc_id = ?",
                           (account_id, doc.doc_id)).fetchone()
        if row is not None and row[0] == digest:
            return None
        pieces = chunker.chunk_item(doc.doc_id, text, "note" if doc.note else "turn")
        now = int(time.time() * 1000)

        def write(conn):
            if of_a_row and conn.execute("SELECT 1 FROM items WHERE account_id = ? LIMIT 1", (account_id,)).fetchone() is None:
                return False
            conn.execute("DELETE FROM search_chunks WHERE account_id = ? AND doc_id = ?", (account_id, doc.doc_id))
            for piece in pieces:
                conn.execute(
                    "INSERT INTO search_chunks (account_id, id, doc_id, kind, chunk, scope, parent, text, idents,"
                    " created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (account_id, piece["id"], doc.doc_id, doc.kind, piece["chunk"], doc.scope, doc.parent,
                     piece["text"], " ".join(identifiers(piece["text"])), doc.created_at))
            conn.execute(
                "INSERT INTO search_docs (account_id, doc_id, kind, hash, chunks, scope, parent, meta, created_at,"
                " indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, doc_id) DO UPDATE SET"
                " kind = excluded.kind, hash = excluded.hash, chunks = excluded.chunks, scope = excluded.scope,"
                " parent = excluded.parent, meta = excluded.meta, created_at = excluded.created_at,"
                " indexed_at = excluded.indexed_at",
                (account_id, doc.doc_id, doc.kind, digest, len(pieces), doc.scope, doc.parent,
                 json.dumps(doc.meta, default=str), doc.created_at, now))
            return True

        if not self.db.write(write):
            return None
        self._drop_vectors(account_id, [doc.doc_id])
        return len(pieces)

    def remove(self, account_id: str, doc_ids: Iterable[str]) -> int:
        ids = list(doc_ids)
        if not ids:
            return 0

        def delete(conn):
            removed = 0
            for doc_id in ids:
                removed += conn.execute("DELETE FROM search_docs WHERE account_id = ? AND doc_id = ?",
                                        (account_id, doc_id)).rowcount
                conn.execute("DELETE FROM search_chunks WHERE account_id = ? AND doc_id = ?", (account_id, doc_id))
            return removed

        removed = self.db.write(delete)
        self._drop_vectors(account_id, ids)
        for listener in self.removed_listeners:
            try:
                listener(account_id, ids)
            except Exception:
                logger.warning("A search index listener failed", exc_info=True)
        return removed

    def _drop_vectors(self, account_id: str, doc_ids: list[str]) -> None:
        for (model,) in self.db.conn().execute("SELECT model FROM vector_collections").fetchall():
            self.vectors.delete(model, account_id=account_id, item_ids=doc_ids)

    def hashes(self, account_id: str, kind: str) -> dict[str, str]:
        rows = self.db.conn().execute("SELECT doc_id, hash FROM search_docs WHERE account_id = ? AND kind = ?",
                                      (account_id, kind)).fetchall()
        return {r[0]: r[1] for r in rows}

    def keep_only(self, account_id: str, kind: str, keep: Iterable[str]) -> int:
        """Removes the account's documents of a kind that aren't in `keep`."""
        wanted = set(keep)
        gone = [d for d in self.hashes(account_id, kind) if d not in wanted]
        return self.remove(account_id, gone)

    # --- vectors -------------------------------------------------------------
    def pending(self, limit: int, account_id: Optional[str] = None) -> list[tuple]:
        """Chunks without a vector of their partition's model, newest first."""
        out: list[tuple] = []
        for account in ([account_id] if account_id is not None else self._accounts()):
            model = self.model_for(account)
            if model is None:
                continue
            out += self.db.conn().execute(
                "SELECT rid, account_id, id, doc_id, kind, chunk, scope, parent, text, created_at FROM search_chunks"
                " WHERE account_id = ? AND (embedded IS NULL OR embedded != ?) ORDER BY created_at DESC, rid DESC LIMIT ?",
                (account, model, limit)).fetchall()
        out.sort(key=lambda r: (r[9] or "", r[0]), reverse=True)
        return out[:limit]

    def pending_count(self, account_id: Optional[str] = None) -> int:
        total = 0
        for account in ([account_id] if account_id is not None else self._accounts()):
            model = self.model_for(account)
            if model is None:
                continue
            total += self.db.conn().execute(
                "SELECT COUNT(*) FROM search_chunks WHERE account_id = ? AND (embedded IS NULL OR embedded != ?)",
                (account, model)).fetchone()[0]
        return total

    def store_vectors(self, rows: list[tuple], vectors: list[list[float]]) -> int:
        """Stores the vectors of chunks read by `pending`, each in its partition's
        model; a chunk replaced meanwhile is skipped."""
        conn = self.db.conn()
        by_account: dict[str, list] = {}
        for row, vector in zip(rows, vectors):
            current = conn.execute("SELECT text FROM search_chunks WHERE rid = ?", (row[0],)).fetchone()
            if current is not None and current[0] == row[8]:
                by_account.setdefault(row[1], []).append((row, vector))
        stored = 0
        for account, live in by_account.items():
            embedder = self.embedder_for(account)
            model = getattr(embedder, "model_id", None)
            if model is None:
                continue
            self.vectors.upsert(model, [{
                "id": row[2], "account_id": row[1], "item_id": row[3], "chunk": row[5], "data_type": row[4],
                "text": None, "metadata": {"scope": row[6], "parent": row[7]}, "vector": vector,
            } for row, vector in live], **self._vector_params(embedder))

            def mark(conn, live=live, model=model):
                return [row[3] for row, _ in live if not
                        conn.execute("UPDATE search_chunks SET embedded = ? WHERE rid = ? AND text = ?", (model, row[0], row[8])).rowcount]

            gone = self.db.write(mark)
            if gone:
                self.vectors.delete(model, account_id=account, item_ids=gone)
            stored += len(live) - len(gone)
        return stored

    # --- reads ---------------------------------------------------------------
    def _filters(self, accounts: list[str], kinds: Optional[Iterable[str]], scopes: Optional[Iterable[str]],
                 parents: Optional[Iterable[str]]) -> tuple[str, list]:
        where = [f"c.account_id IN ({','.join('?' * len(accounts))})"]
        params: list = list(accounts)
        for column, values in (("kind", kinds), ("scope", scopes), ("parent", parents)):
            if values is not None:
                values = list(values)
                if not values:
                    return "0", []
                where.append(f"c.{column} IN ({','.join('?' * len(values))})")
                params += values
        return " AND ".join(where), params

    def keyword(self, query: str, accounts: list[str], *, kinds=None, scopes=None, parents=None,
                limit: int = CANDIDATES) -> list[Hit]:
        """The word index first (all words, the last a prefix, bm25), then the
        trigram index over identifiers while there is room."""
        limit = max(1, min(MAX_HITS, limit))
        where, params = self._filters(accounts, kinds, scopes, parents)
        if where == "0":
            return []
        hits: list[Hit] = []
        seen: set[int] = set()
        conn = self.db.conn()
        for table, match in (("search_fts", words_query(query)), ("search_trigram", trigram_query(query))):
            if not match or len(hits) >= limit:
                continue
            try:
                rows = conn.execute(
                    f"SELECT {_HIT_COLUMNS}, bm25({table}) AS rank FROM {table} f JOIN search_chunks c ON c.rid = f.rowid"
                    f" WHERE {table} MATCH ? AND {where} ORDER BY rank, c.rid LIMIT ?",
                    [match, *params, limit]).fetchall()
            except Exception:
                logger.warning("A keyword query could not run on %s", table, exc_info=True)
                continue
            for row in rows:
                if row[0] in seen:
                    continue
                seen.add(row[0])
                hit = _hit(row)
                hit.score = -float(row[10])
                hits.append(hit)
                if len(hits) >= limit:
                    break
        return hits

    def semantic(self, vectors: dict[str, list[float]], accounts: list[str], *, kinds=None, scopes=None, parents=None,
                 limit: int = CANDIDATES) -> list[Hit]:
        """Nearest chunks by cosine within the filters, best first; `vectors` is
        the query embedded per model (`query_vectors`), each account searched
        in its own model's table."""
        found: list[tuple[str, str, float]] = []
        for account in accounts:
            model = self.model_for(account)
            vector = vectors.get(model) if model is not None else None
            if vector is None:
                continue
            for row in self.vectors.search(model, vector, account_id=account, top_k=limit * 4 if (scopes or parents) else limit,
                                           data_types=list(kinds) if kinds is not None else None):
                metadata = row.get("metadata") or {}
                if scopes is not None and metadata.get("scope") not in set(scopes):
                    continue
                if parents is not None and metadata.get("parent") not in set(parents):
                    continue
                found.append((account, row["id"], float(row["score"])))
        found.sort(key=lambda f: -f[2])
        found = found[:limit]
        if not found:
            return []
        conn = self.db.conn()
        hits = []
        for account, chunk_id, score in found:
            row = conn.execute(f"SELECT {_HIT_COLUMNS} FROM search_chunks c WHERE c.account_id = ? AND c.id = ?",
                               (account, chunk_id)).fetchone()
            if row is not None:
                hit = _hit(row)
                hit.score = hit.cosine = score
                hits.append(hit)
        return hits

    def query_vectors(self, query: str, accounts: list[str]) -> dict[str, list[float]]:
        """The query embedded once per model the accounts search in; a model that
        can't embed it right now is left out (that account answers by words)."""
        out: dict[str, list[float]] = {}
        for account in accounts:
            embedder = self.embedder_for(account)
            model = getattr(embedder, "model_id", None)
            if model is None or model in out or not getattr(embedder, "loaded", False):
                continue
            try:
                out[model] = embedder.embed_query(query)
            except Exception:
                logger.warning("The query could not be embedded on %s; searching by words", model, exc_info=True)
        return out

    def hybrid(self, query: str, accounts: list[str], *, kinds=None, scopes=None, parents=None,
               limit: int = CANDIDATES, candidates: int = CANDIDATES) -> tuple[list[Hit], str]:
        """Keyword and vector hits fused by reciprocal rank, and the mode."""
        keyword = self.keyword(query, accounts, kinds=kinds, scopes=scopes, parents=parents, limit=candidates)
        vectors = self.query_vectors(query, accounts)
        semantic = self.semantic(vectors, accounts, kinds=kinds, scopes=scopes, parents=parents,
                                 limit=candidates) if vectors else []
        by_rid = {h.rid: h for h in keyword}
        for hit in semantic:
            by_rid.setdefault(hit.rid, hit).cosine = hit.cosine
        fused = reciprocal_rank_fusion([[h.rid for h in keyword], [h.rid for h in semantic]])[:max(1, limit)]
        hits = []
        for rid, score, ranks in fused:
            hit = by_rid[rid]
            hit.score, hit.keyword_rank, hit.vector_rank = score, ranks[0], ranks[1]
            hits.append(hit)
        return hits, ("semantic" if vectors and self.has_vectors(accounts) else "keyword")

    def has_vectors(self, accounts: list[str]) -> bool:
        return any(self.model_for(a) is not None and self.vectors.count(self.model_for(a), account_id=a) for a in accounts)

    def counts(self) -> dict:
        out = {k: {"indexed": 0, "total": 0} for k in KINDS}
        for account, kind, embedded, total in self.db.conn().execute(
                "SELECT account_id, kind, embedded, COUNT(*) FROM search_chunks GROUP BY account_id, kind, embedded").fetchall():
            entry = out.setdefault(kind, {"indexed": 0, "total": 0})
            entry["total"] += int(total)
            if embedded is not None and embedded == self.model_for(account):
                entry["indexed"] += int(total)
        return out

    def doc_meta(self, account_id: str, doc_id: str) -> Optional[dict]:
        row = self.db.conn().execute("SELECT meta FROM search_docs WHERE account_id = ? AND doc_id = ?",
                                     (account_id, doc_id)).fetchone()
        return json.loads(row[0]) if row else None


# --- the indexer --------------------------------------------------------------

class Indexer:
    """Keeps the index current: rows the store reports, a reconcile pass over
    the store at start, and the vectors, made in the background."""

    def __init__(self, index: SearchIndex, storage):
        self.index = index
        self.storage = storage
        self.paused: set[str] = set()
        self._queue: dict[tuple[str, str, str], None] = {}
        self._queue_lock = threading.Lock()
        self._wake: Optional[asyncio.Event] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._task: Optional[asyncio.Task] = None
        self._stopped = False
        self.phase = "idle"
        self.last_error: Optional[str] = None
        self.last_indexed_at: Optional[str] = None
        self.progress: Optional[dict] = None
        self.embedded_total = 0
        self.embed_seconds = 0.0

    # --- the hook ------------------------------------------------------------
    def changed(self, account_id: str, table: str, pk: str) -> None:
        if table not in _SOURCES and table != "Conversation":
            return
        with self._queue_lock:
            self._queue[(account_id, table, pk)] = None
        self._poke()

    def _poke(self) -> None:
        loop, wake = self._loop, self._wake
        if loop is None or wake is None:
            return
        try:
            loop.call_soon_threadsafe(wake.set)
        except RuntimeError:
            pass

    def pause(self, reasons: Iterable[str]) -> None:
        self.paused = {r for r in reasons if r in PAUSE_REASONS}
        self._poke()

    # --- turning rows into documents -----------------------------------------
    def _row(self, account_id: str, table: str, pk: str) -> Optional[dict]:
        row = self.index.db.conn().execute("SELECT body FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                                           (account_id, table, pk)).fetchone()
        return json.loads(row[0]) if row else None

    def _latest(self, account_id: str, table: str, doc_id_of_row: Optional[str]) -> Optional[dict]:
        """The newest version among a versioned item's rows."""
        best = None
        for (body,) in self.index.db.conn().execute("SELECT body FROM items WHERE account_id = ? AND tbl = ?",
                                                    (account_id, table)).fetchall():
            row = json.loads(body)
            doc = _SOURCES[table](row)
            if doc is None or doc.doc_id != doc_id_of_row:
                continue
            version = int(_body(row).get("version") or 0)
            if best is None or version >= best[0]:
                best = (version, row)
        return best[1] if best else None

    def _conversation(self, account_id: str, conversation_id: str) -> Optional[dict]:
        return self._row(account_id, "Conversation", conversation_id)

    def _space_of(self, conversation: Optional[dict]) -> str:
        return "build" if str((conversation or {}).get("space") or "").lower() == "build" else "chat"

    def _with_scope(self, account_id: str, doc: Doc) -> Doc:
        if doc.kind != "message":
            return doc
        conversation = self._conversation(account_id, doc.parent)
        if conversation is not None and _deleted(conversation):
            return Doc(doc.doc_id, doc.kind, "", doc.created_at)
        return Doc(doc.doc_id, doc.kind, doc.text, doc.created_at, self._space_of(conversation), doc.parent, doc.meta)

    def apply(self, account_id: str, table: str, pk: str) -> None:
        if table == "Conversation":
            self._conversation_changed(account_id, pk)
            return
        extractor = _SOURCES.get(table)
        if extractor is None:
            return
        row = self._row(account_id, table, pk)
        if row is None:
            self._row_gone(account_id, table, pk)
            return
        doc = extractor(row)
        if table in _VERSIONED and doc is not None:
            latest = self._latest(account_id, table, doc.doc_id)
            doc = extractor(latest) if latest is not None else None
        if doc is None:
            self._row_gone(account_id, table, pk, row)
            return
        self.index.put(account_id, self._with_scope(account_id, doc), of_a_row=True)

    def _row_gone(self, account_id: str, table: str, pk: str, row: Optional[dict] = None) -> None:
        """A row deleted or no longer indexable: its document goes, unless an older version stands."""
        prefix = {"Message": "message:", "CustomerMemory": "memory:"}.get(table)
        if prefix is not None:
            self.index.remove(account_id, [prefix + pk])
            return
        if row is None or table not in _VERSIONED:
            self.reconcile_table(account_id, table)
            return
        body = _body(row)
        item_id = body.get("instructionId") or body.get("partId") or body.get("id")
        kind = "instruction" if table == "Instructions" else "part"
        latest = self._latest(account_id, table, f"{kind}:{item_id}") if item_id else None
        doc = _SOURCES[table](latest) if latest else None
        if doc is None:
            self.index.remove(account_id, [f"{kind}:{item_id}"])
        else:
            self.index.put(account_id, doc, of_a_row=True)

    def _conversation_changed(self, account_id: str, conversation_id: str) -> None:
        conversation = self._conversation(account_id, conversation_id)
        rows = self.index.db.conn().execute(
            "SELECT pk FROM items WHERE account_id = ? AND tbl = 'Message' AND json_extract(body, '$.conversationId') = ?",
            (account_id, conversation_id)).fetchall()
        if conversation is None or _deleted(conversation):
            self.index.remove(account_id, [f"message:{r[0]}" for r in rows])
            return
        space = self._space_of(conversation)
        for (pk,) in rows:
            meta = self.index.db.conn().execute(
                "SELECT scope FROM search_docs WHERE account_id = ? AND doc_id = ?", (account_id, f"message:{pk}")).fetchone()
            if meta is None or meta[0] != space:
                self.apply(account_id, "Message", pk)

    def reconcile_table(self, account_id: Optional[str], table: str) -> dict:
        """The tables of one table's kind (of one account, or all) against the index."""
        kind = _TABLE_KINDS.get(table)
        tables = [t for t in _SOURCES if _TABLE_KINDS.get(t) == kind] if kind else [table]
        return self.reconcile(tables, account_id)

    def reconcile(self, tables: Optional[list[str]] = None, account_id: Optional[str] = None) -> dict:
        """Rows of the store against the index: changed documents put, documents
        whose row is gone removed, per account and kind."""
        tables = list(tables or _SOURCES)
        docs: dict[tuple[str, str], tuple[int, Doc]] = {}
        kinds: set[str] = set()
        conn = self.index.db.conn()
        for table in tables:
            extractor = _SOURCES[table]
            if table in _TABLE_KINDS:
                kinds.add(_TABLE_KINDS[table])
            sql, params = "SELECT account_id, body FROM items WHERE tbl = ?", [table]
            if account_id is not None:
                sql += " AND account_id = ?"
                params.append(account_id)
            for account, body in conn.execute(sql, params).fetchall():
                row = json.loads(body)
                doc = extractor(row)
                if doc is None:
                    continue
                kinds.add(doc.kind)
                version = int(_body(row).get("version") or 0)
                key = (account, doc.doc_id)
                if key in docs and docs[key][0] > version:
                    continue
                docs[key] = (version, doc)
        accounts = {a for a, _ in docs}
        if account_id is not None:
            accounts.add(account_id)
        else:
            accounts |= {r[0] for r in conn.execute(
                "SELECT DISTINCT account_id FROM search_docs WHERE account_id != ?", (AGENT_DATA,)).fetchall()}
        changed = 0
        for (account, _), (_, doc) in docs.items():
            if self.index.put(account, self._with_scope(account, doc), of_a_row=True) is not None:
                changed += 1
        removed = 0
        for account in accounts:
            for kind in kinds:
                removed += self.index.keep_only(account, kind, [d for (a, d), (_, doc) in docs.items()
                                                                if a == account and doc.kind == kind])
        return {"changed": changed, "removed": removed}

    # --- the loop ------------------------------------------------------------
    def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        self._stopped = True
        self._poke()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):
                pass

    def _drain(self) -> list[tuple[str, str, str]]:
        with self._queue_lock:
            items = list(self._queue)
            self._queue.clear()
        return items

    def _apply_queued(self) -> int:
        items = self._drain()
        for account_id, table, pk in items:
            try:
                self.apply(account_id, table, pk)
            except Exception:
                logger.warning("A row could not be indexed (%s)", table, exc_info=True)
        return len(items)

    def _runs_active(self) -> bool:
        try:
            from hosts.mac import awake

            return awake.active_runs() > 0
        except Exception:
            return False

    def held(self) -> bool:
        """Standing still: a pause reason, or a run working right now (it gets the CPU)."""
        return bool(self.paused) or self._runs_active()

    def _embed_some(self, budget: int) -> int:
        """Embeds up to `budget` chunks, each on its partition's model: granite one
        chunk at a time (its vectors are the same alone on every host), a vendor
        model a batch per gateway call and at most VENDOR_EMBED_PASS_CHUNKS a
        pass. Stops at a pause, a live run or a queued row; a vendor call that
        fails leaves its chunks pending for the next pass."""
        done = 0
        vendor_done = 0
        skipped: set[str] = set()
        while done < budget and not self.held() and not self._stopped:
            # One partition's batch at a time, so a model that can't embed now never holds the others up.
            rows: list = []
            for account in self.index._accounts():
                if account not in skipped:
                    rows = self.index.pending(EMBED_WRITE_BATCH, account)
                    if rows:
                        break
            if not rows:
                break
            account = rows[0][1]
            embedder = self.index.embedder_for(account)
            if embedder is None or not getattr(embedder, "loaded", False):
                skipped.add(account)
                continue
            vendor = embedder is not self.index.embedder
            if vendor and vendor_done >= VENDOR_EMBED_PASS_CHUNKS:
                skipped.add(account)
                continue
            started = time.perf_counter()
            try:
                vectors = embedder.embed([row[8] for row in rows]) if vendor else [embedder.embed([row[8]])[0] for row in rows]
            except Exception:
                logger.warning("Chunks of %s could not be embedded on %s; they wait for the next pass", account,
                               embedder.model_id, exc_info=True)
                skipped.add(account)
                continue
            self.embed_seconds += time.perf_counter() - started
            self.index.store_vectors(rows, vectors)
            done += len(rows)
            if vendor:
                vendor_done += len(rows)
            self.embedded_total += len(rows)
            if self.progress is not None:
                self.progress["done"] += len(rows)
            if self._queue:
                break
        return done

    async def _run(self) -> None:
        try:
            self.phase = "indexing"
            totals = await asyncio.to_thread(self.reconcile)
            logger.info("Search index reconciled: %d changed, %d removed", totals["changed"], totals["removed"])
        except Exception:
            self.last_error = "SEARCH_INDEX_FAILED"
            logger.exception("The search index could not be reconciled")
        while not self._stopped:
            try:
                if self._queue:
                    self.phase = "indexing"
                    await asyncio.to_thread(self._apply_queued)
                pending = await asyncio.to_thread(self.index.pending_count)
                if pending and not self.held():
                    self.phase = "embedding"
                    if self.progress is None:
                        self.progress = {"done": 0, "total": pending}
                    if await asyncio.to_thread(self._embed_some, EMBED_PASS_CHUNKS) == 0:
                        # Every pending chunk waits on a model that can't embed right now: look again later.
                        pending = 0
                    else:
                        continue
                if pending == 0 and self.progress is not None:
                    self.last_indexed_at = _now_iso()
                    self.progress = None
                self.phase = "paused" if self.held() and pending else "idle"
            except asyncio.CancelledError:
                raise
            except Exception:
                self.last_error = "SEARCH_INDEX_FAILED"
                logger.exception("A search index pass failed")
                await asyncio.sleep(5)
            self._wake.clear()
            if self._queue:
                continue
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=2 if self._runs_active() else 30)
            except asyncio.TimeoutError:
                pass

    async def idle(self, timeout: float = 30.0) -> bool:
        """True once nothing is queued and nothing is left to embed (tests)."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self._queue and (self.paused or not await asyncio.to_thread(self.index.pending_count)):
                return True
            await asyncio.sleep(0.05)
        return False

    def status(self) -> dict:
        counts = self.index.counts()
        embedder = self.index.embedder
        rate = (self.embedded_total / self.embed_seconds * 60) if self.embed_seconds > 0 else None
        progress = None
        if self.progress is not None:
            left = max(0, self.progress["total"] - self.progress["done"])
            progress = {**self.progress, "ratePerMinute": round(rate) if rate else None,
                        "etaSeconds": round(left / rate * 60) if rate else None}
        return {
            "phase": self.phase,
            "pausedBy": sorted(self.paused),
            "chunks": {
                "indexed": sum(c["indexed"] for c in counts.values()),
                "total": sum(c["total"] for c in counts.values()),
                "byKind": counts,
            },
            "model": ({"id": embedder.model_id, "dims": getattr(embedder, "dims", None),
                       "ready": bool(getattr(embedder, "loaded", False))} if embedder is not None else None),
            "accountModels": {account: e.model_id for account, e in self.index.account_embedders.items()},
            "progress": progress,
            "lastIndexedAt": self.last_indexed_at,
            "lastError": self.last_error,
        }


_TABLE_KINDS = {"Message": "message", "Instructions": "instruction", "Parts": "part", "CustomerParts": "part",
                "CustomerMemory": "memory"}


def _now_iso() -> str:
    import datetime

    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class LocalSearchPort:
    """ports.search on the Mac: knowledge search over the account's past
    conversations and memory recall, from the one index."""

    def __init__(self, idx: SearchIndex, storage):
        self.index = idx
        self.storage = storage

    def _replies_and_prompts(self, account_id: str, message_ids: Iterable[str]) -> set[str]:
        out = set()
        for message_id in message_ids:
            out.add(message_id)
            row = self.storage.get_item(account_id, "Message", {"messageId": message_id}) or {}
            if row.get("previousMessageId"):
                out.add(row["previousMessageId"])
        return out

    def knowledge(self, account_id, query, *, top_n, min_score, exclude_message_ids=(), conversation_keys=None):
        if conversation_keys is not None and not conversation_keys:
            return []
        excluded = self._replies_and_prompts(account_id, exclude_message_ids)
        hits, mode = self.index.hybrid(query, [account_id], kinds=["message"], parents=conversation_keys,
                                       limit=CANDIDATES, candidates=CANDIDATES)
        titles: dict[str, Optional[str]] = {}
        out = []
        for hit in hits:
            message_id = hit.doc_id.split(":", 1)[1]
            if message_id in excluded:
                continue
            if mode == "semantic" and (hit.cosine is None or hit.cosine < min_score):
                continue
            if hit.parent not in titles:
                row = self.storage.get_item(account_id, "Conversation", {"conversationId": hit.parent})
                titles[hit.parent] = None if row is None or _deleted(row) else (row.get("title") or "")
            if titles[hit.parent] is None:
                continue
            result = {"id": hit.id, "distance": hit.cosine if hit.cosine is not None else 0.0,
                      "entity": {"note_value": hit.text, "conversation_key": hit.parent, "message_key": message_id},
                      "source_collection": "conversation_local"}
            if titles[hit.parent]:
                result["conversation_title"] = titles[hit.parent]
            out.append(result)
        from graph.visibility import unique_texts

        out = unique_texts(out)
        out.sort(key=lambda r: r["distance"], reverse=True)
        return out[:top_n]

    def memories(self, account_id, query, *, top_k, min_score, among=None):
        vectors = self.index.query_vectors(query, [account_id])
        if not vectors:
            return None
        best: dict[str, float] = {}
        for hit in self.index.semantic(vectors, [account_id], kinds=["memory"], limit=max(top_k * 4, 16)):
            memory_id = hit.doc_id.split(":", 1)[1]
            if hit.cosine is None or hit.cosine < min_score or (among is not None and memory_id not in among):
                continue
            best[memory_id] = max(best.get(memory_id, -1.0), hit.cosine)
        return sorted(best.items(), key=lambda kv: kv[1], reverse=True)[:top_k]


# --- the process's one index --------------------------------------------------

_index: Optional[SearchIndex] = None
_indexer: Optional[Indexer] = None


def install(database, vectors, storage) -> SearchIndex:
    """Opens the index on the store; storage writes reach the indexer from now on."""
    global _index, _indexer
    from hosts.mac.storage import KEYED_ACCOUNT_TABLES

    ensure_schema(database)
    KEYED_ACCOUNT_TABLES.update(ACCOUNT_TABLES)
    _index = SearchIndex(database, vectors)
    _indexer = Indexer(_index, storage)
    if hasattr(storage, "add_listener"):
        storage.add_listener(item_changed)
    return _index


def index() -> SearchIndex:
    if _index is None:
        raise RuntimeError("the search index is not installed")
    return _index


def indexer() -> Indexer:
    if _indexer is None:
        raise RuntimeError("the search index is not installed")
    return _indexer


def item_changed(account_id: str, table: str, pk: str) -> None:
    """The hook: a row of the store was written or deleted. Cheap; the indexer
    reads the row later on its own thread."""
    if _indexer is not None:
        _indexer.changed(account_id, table, pk)


def set_embedder(embedder) -> None:
    if _index is not None:
        _index.embedder = embedder
    if _indexer is not None:
        _indexer._poke()


def set_account_embedder(account_id: str, embedder) -> bool:
    """The account's vendor model for its partition (None: granite); True when it changed."""
    if _index is None:
        return False
    changed = _index.set_account_embedder(account_id, embedder)
    if changed and _indexer is not None:
        _indexer._poke()
    return changed


async def start(embedder) -> None:
    set_embedder(embedder)
    if _indexer is not None:
        _indexer.start()


async def stop() -> None:
    if _indexer is not None:
        await _indexer.stop()


def reset() -> None:
    """Forget the process's index (tests)."""
    global _index, _indexer
    _index = _indexer = None
