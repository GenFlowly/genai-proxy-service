"""The text index in SQLite: FTS5 over each chunk's tokens, and an FTS5
trigram index over its identifiers.

Constraints:

* Tokens are cut in Python (text_common.index_tokens) and kept in `words`;
  the word index reads that column with the `ascii` tokenizer and `_` as a
  token character. Every character of a stored token is then a token
  character (a-z, 0-9, `_`, or above U+007F, which `ascii` never folds or
  splits), so FTS5 holds exactly core.search.terms.tokens of the text: no
  stemming, no diacritic folding, no other cut of an unspaced script. FTS5's own
  `unicode61` cannot do that (it folds case by its own tables and splits on
  its own idea of a letter).
* `words` is a space, the tokens two spaces apart, a space: a token's
  occurrences are then the occurrences of the token between two spaces, and a
  chunk's frequencies are counted in the row.
* A MATCH expression is built from quoted lexemes only; a term that no token
  can equal (text_common.plan) never reaches it.
* FTS5's bm25() is not used: its statistics are of every chunk in the file,
  whatever partitions a search names. The word index answers with the chunks
  holding each phrase; which of them are offered and what they score is
  text_common's.
* What a search reads of a whole partition it reads from the `_newest` index
  alone, never from the rows, whose text would have to be paged in. When few
  chunks are posted, it reads those instead.
* A CROSS JOIN is read in the order written: the planner would otherwise walk
  a partition to look each of its chunks up in the few that were found.
* The identifier index matches as written (trigram, case sensitive); a word
  under three characters cannot use it and is looked for in the rows.
* `db` is opened by its owner and never here (adapters.sqlite_db).
* A deleted row is overwritten, but FTS5 only marks its words as deleted: they
  stay in the index, with their places in the text, until the index is written
  anew. remove_partition does that, in steps that let other writers in
  between; after a single delete or a replaced item the host's next
  erase_deleted does. The `_erase` table says whether there is anything to
  drop: 1 since a chunk was deleted, and a random number for each run that has
  begun and not ended. A run takes away its own number and those it found.
  FTS5's own `secure-delete` mode is not used: it takes 35 ms for each chunk
  (0.5 ms without), and the writer's lock for 26 s when a thousand go at once.
* FTS5 drops the marks only from a merge into its highest level. It makes such
  a merge only of segments on different levels, and never rewrites one that is
  alone. So everything is merged twice, each time after a row was added and
  deleted again: the first merge leaves one segment above the lowest level,
  where the row's own segments then are, and the second drops every mark. A
  segment as small as the row's is moved down beside them: an index of no more
  pages than one step writes is rebuilt from the rows instead.
"""
import json
import secrets
import sqlite3
from collections import Counter
from typing import Optional, Sequence

from encoding_library.adapters import text_common
from encoding_library.adapters.sqlite_db import SqliteDatabase, overwriting
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core import metrics
from encoding_library.core.types import Chunk, ChunkRef, Doc, StoredChunk, TextHit

ADAPTER = "sqlite_text"
DEFAULT_TABLE = "rag_chunks"
DEFAULT_SCHEMA_TABLE = "rag_schema"
DEFAULT_DELETE_BATCH = 1_000
SCHEMA_VERSION = 1
TRIGRAM_CHARS = 3
GET_BATCH = 200
# The index pages one step of a merge writes: about 25 ms of the writer's lock.
MERGE_PAGES = 100
# How many of a query's words the identifier index is asked for (the longest); each row is checked for them all.
MATCHED_WORDS = 8

_COLUMNS = 'c."partition", c.kind, c."key", c.n, c.text, c.version, c.scope, c.parent, c.created_at, c.meta'
_ITEM = '"partition" = :partition AND kind = :kind AND "key" = :key'
_FILTER = (
    "(:kinds IS NULL OR c.kind IN (SELECT value FROM json_each(:kinds)))"
    " AND (:scopes IS NULL OR c.scope IN (SELECT value FROM json_each(:scopes)) OR (:scope_null AND c.scope IS NULL))"
    " AND (:parents IS NULL OR c.parent IN (SELECT value FROM json_each(:parents))"
    " OR (:parent_null AND c.parent IS NULL))"
    ' AND (:keys IS NULL OR c."key" IN (SELECT value FROM json_each(:keys)))'
)
# A partition's chunks from the newest on, undated last; SQLite sorts NULL under every text.
_NEWEST_FIRST = 'c.created_at DESC, c."partition", c.kind, c."key", c.n'


def _migrations(table: str) -> tuple[tuple[int, tuple[str, ...]], ...]:
    words, idents = f"{table}_words", f"{table}_idents"
    return ((1, (
        f"""CREATE TABLE {table} (
            id          INTEGER PRIMARY KEY,
            "partition" TEXT NOT NULL,
            kind        TEXT NOT NULL,
            "key"       TEXT NOT NULL,
            n           INTEGER NOT NULL,
            version     INTEGER NOT NULL,
            text        TEXT NOT NULL,
            words       TEXT NOT NULL,
            ntokens     INTEGER NOT NULL,
            idents      TEXT NOT NULL,
            scope       TEXT,
            parent      TEXT,
            created_at  TEXT,
            meta        TEXT NOT NULL CHECK (json_valid(meta)),
            UNIQUE ("partition", kind, "key", n)
        )""",
        f"CREATE TABLE {table}_erase (step INTEGER PRIMARY KEY)",
        f'CREATE INDEX {table}_newest ON {table} ("partition", created_at DESC, kind, "key", n, scope, parent, ntokens)',
        f"""CREATE VIRTUAL TABLE {words} USING fts5(
            words, content='{table}', content_rowid='id', tokenize="ascii tokenchars '_'")""",
        f"""CREATE VIRTUAL TABLE {idents} USING fts5(
            idents, content='{table}', content_rowid='id', tokenize="trigram case_sensitive 1")""",
        f"""CREATE TRIGGER {table}_ai AFTER INSERT ON {table} BEGIN
            INSERT INTO {words} (rowid, words) VALUES (new.id, new.words);
            INSERT INTO {idents} (rowid, idents) VALUES (new.id, new.idents);
        END""",
        f"""CREATE TRIGGER {table}_ad AFTER DELETE ON {table} BEGIN
            INSERT INTO {words} ({words}, rowid, words) VALUES ('delete', old.id, old.words);
            INSERT INTO {idents} ({idents}, rowid, idents) VALUES ('delete', old.id, old.idents);
            INSERT OR IGNORE INTO {table}_erase (step) VALUES (1);
        END""",
        f"""CREATE TRIGGER {table}_au AFTER UPDATE OF words, idents ON {table} BEGIN
            INSERT INTO {words} ({words}, rowid, words) VALUES ('delete', old.id, old.words);
            INSERT INTO {idents} ({idents}, rowid, idents) VALUES ('delete', old.id, old.idents);
            INSERT INTO {words} (rowid, words) VALUES (new.id, new.words);
            INSERT INTO {idents} (rowid, idents) VALUES (new.id, new.idents);
            INSERT OR IGNORE INTO {table}_erase (step) VALUES (1);
        END""",
    )),)


def _words(tokens: Sequence[str]) -> str:
    return " " + "  ".join(tokens) + " " if tokens else ""


def _quoted(lexeme: str) -> str:
    return '"' + lexeme.replace('"', '""') + '"'


def _filters(kinds: text_common.Wanted, scopes: text_common.Wanted, parents: text_common.Wanted,
             keys: text_common.Wanted) -> dict:
    def listed(wanted: text_common.Wanted) -> Optional[str]:
        return None if wanted.values is None else json.dumps(list(wanted.values))

    return {"kinds": listed(kinds), "scopes": listed(scopes), "scope_null": int(scopes.null),
            "parents": listed(parents), "parent_null": int(parents.null), "keys": listed(keys)}


def _in_partitions(partitions: Sequence[str]) -> tuple[str, dict]:
    """The condition every search statement carries. A bound list, not a
    json_each: the rows of one partition then come in the index's order."""
    names = [f"partition_{index}" for index in range(len(partitions))]
    return 'c."partition" IN (' + ", ".join(":" + name for name in names) + ")", dict(zip(names, partitions))


class _Postings:
    """Which phrases each chunk of the partitions searched holds, as a bit per phrase.
    `posted`: the rowids the word index has under each phrase, whatever the
    partition; `newest_first`: (rowid, tokens, whether the filters let it
    through) of the partitions' chunks, or of those of them that are posted;
    `chunks` and `tokens`: of the partitions."""

    def __init__(self, newest_first: Sequence[tuple[int, int, int]], posted: Sequence[Sequence[int]], least: int,
                 chunks: int, tokens: int):
        held = dict.fromkeys((rowid for rowid, _, _ in newest_first), 0)
        for index, rowids in enumerate(posted):
            bit = 1 << index
            for rowid in rowids:
                if rowid in held:
                    held[rowid] |= bit
        phrases = {bits: [i for i in range(len(posted)) if bits >> i & 1] for bits in set(held.values())}
        self.chunks, self.tokens = chunks, tokens
        self.holding = [0] * len(posted)
        for bits, rows in Counter(held.values()).items():
            for index in phrases[bits]:
                self.holding[index] += rows
        # (phrases held, how rare they are) -> the matching chunks, newest first.
        order = {bits: (len(of), sum(chunks - self.holding[i] for i in of)) for bits, of in phrases.items()}
        self._tiers: dict[tuple[int, int], list[int]] = {}
        for rowid, _, passes in newest_first:
            tier = order[held[rowid]]
            if passes and tier[0] >= least:
                self._tiers.setdefault(tier, []).append(rowid)
        self.matching = sum(len(rowids) for rowids in self._tiers.values())

    def offered(self, wanted: int, most: int) -> list[int]:
        out: list[int] = []
        filled = None
        for tier in sorted(self._tiers, reverse=True):
            if len(out) >= most or (filled is not None and tier[0] < filled):
                break
            out.extend(self._tiers[tier])
            if len(out) >= wanted:
                filled = tier[0]
        return out[:most]


class SqliteText:
    def __init__(self, db: SqliteDatabase, *, table: str = DEFAULT_TABLE, schema_table: str = DEFAULT_SCHEMA_TABLE,
                 delete_batch: int = DEFAULT_DELETE_BATCH, most_scored: int = text_common.DEFAULT_MOST_SCORED):
        self._db = db
        self._delete_batch = max(1, int(delete_batch))
        self._most_scored = int(most_scored)
        self._table = text_common.table_name(table)
        self._schema_table = text_common.table_name(schema_table)
        self._words = f"{self._table}_words"
        self._idents = f"{self._table}_idents"
        t, words, idents = self._table, self._words, self._idents
        self._sql_due = f"SELECT step FROM {t}_erase"
        self._sql_begin = f"INSERT INTO {t}_erase (step) VALUES (?)"
        self._sql_end = f"DELETE FROM {t}_erase WHERE step = ?"
        self._word_indexes = [{
            "page": f"SELECT 1 FROM {index}_data LIMIT 1 OFFSET ?",
            "rebuild": f"INSERT INTO {index} ({index}) VALUES ('rebuild')",
            "merge": f"INSERT INTO {index} ({index}, rank) VALUES ('merge', ?)",
            "add_row": f"INSERT INTO {index} (rowid, {column}) VALUES (0, 'xxx')",
            "delete_row": f"INSERT INTO {index} ({index}, rowid, {column}) VALUES ('delete', 0, 'xxx')",
        } for index, column in ((self._words, "words"), (self._idents, "idents"))]
        self._sql_version = f"SELECT version FROM {t} WHERE {_ITEM} LIMIT 1"
        self._sql_delete = f"DELETE FROM {t} WHERE {_ITEM}"
        self._sql_delete_partition = (
            f'DELETE FROM {t} WHERE id IN (SELECT id FROM {t} WHERE "partition" = :partition LIMIT :count)')
        self._sql_insert = (
            f'INSERT INTO {t} ("partition", kind, "key", n, version, text, words, ntokens, idents, scope, parent,'
            " created_at, meta) VALUES (:partition, :kind, :key, :n, :version, :text, :words, :ntokens, :idents, :scope,"
            " :parent, :created_at, :meta)")
        self._sql_chunks = f"SELECT {_COLUMNS} FROM {t} c WHERE c.{_ITEM} ORDER BY c.n"
        self._sql_get = (
            f"SELECT {_COLUMNS} FROM json_each(:refs) r JOIN {t} c ON c.\"partition\" = json_extract(r.value, '$[0]')"
            " AND c.kind = json_extract(r.value, '$[1]') AND c.\"key\" = json_extract(r.value, '$[2]')"
            " AND c.n = json_extract(r.value, '$[3]')")
        self._sql_count = f'SELECT count(*) FROM {t} c WHERE c."partition" = :partition AND (:kind IS NULL OR c.kind = :kind)'
        page = (f'SELECT "key", max(version) FROM {t} WHERE "partition" = :partition AND kind = :kind'
                " AND (:parent IS NULL OR parent = :parent)%s")
        order = ' GROUP BY "key" ORDER BY "key" LIMIT :limit'
        self._sql_first_items = page % "" + order
        self._sql_next_items = page % ' AND "key" > :after' + order
        self._sql_posted = f"SELECT json_group_array(rowid) FROM {words} WHERE {words} MATCH :phrase"
        self._sql_searched = f"SELECT count(*), coalesce(sum(c.ntokens), 0) FROM {t} c INDEXED BY {t}_newest WHERE %s"
        self._sql_every_row = (f"SELECT c.id, c.ntokens, {_FILTER} FROM {t} c INDEXED BY {t}_newest"
                               f" WHERE %s ORDER BY {_NEWEST_FIRST}")
        self._sql_posted_rows = (f"SELECT c.id, c.ntokens, {_FILTER} FROM json_each(:rowids) o"
                                 f" CROSS JOIN {t} c ON c.id = o.value WHERE %s ORDER BY {_NEWEST_FIRST}")
        self._sql_offered = (f'SELECT c."partition", c.kind, c."key", c.n, c.ntokens, c.words FROM json_each(:rowids) o'
                             f" CROSS JOIN {t} c ON c.id = o.value WHERE %s")
        every_word = "NOT EXISTS (SELECT 1 FROM json_each(:words) w WHERE instr(c.idents, w.value) = 0)"
        newest = f"ORDER BY {_NEWEST_FIRST} LIMIT :count"
        self._sql_idents = (
            f"SELECT {_COLUMNS} FROM {idents} CROSS JOIN {t} c ON c.id = {idents}.rowid"
            f" WHERE {idents} MATCH :match AND {every_word} AND %s AND {_FILTER} {newest}")
        self._sql_idents_scan = f"SELECT {_COLUMNS} FROM {t} c WHERE {every_word} AND %s AND {_FILTER} {newest}"
        self.ensure_schema()

    # --- schema --------------------------------------------------------------
    def ensure_schema(self) -> None:
        """The index's tables at SCHEMA_VERSION, each migration applied once.
        A file a later version migrated is refused."""
        create = f"CREATE TABLE IF NOT EXISTS {self._schema_table} (name TEXT PRIMARY KEY, version INTEGER NOT NULL)"
        read = f"SELECT version FROM {self._schema_table} WHERE name = ?"
        record = (f"INSERT INTO {self._schema_table} (name, version) VALUES (?, ?)"
                  " ON CONFLICT (name) DO UPDATE SET version = excluded.version")

        def migrate(conn):
            conn.execute(create)
            row = conn.execute(read, (self._table,)).fetchone()
            current = int(row[0]) if row else 0
            if current > SCHEMA_VERSION:
                raise TextIndexError("text_schema_too_new")
            for version, statements in _migrations(self._table):
                if version > current:
                    for statement in statements:
                        conn.execute(statement)
                    conn.execute(record, (self._table, version))

        with metrics.adapter_call(ADAPTER, "ensure_schema"):
            self._db.write(migrate)

    # --- writes --------------------------------------------------------------
    def put(self, doc: Doc, chunks: Sequence[Chunk]) -> None:
        with metrics.adapter_call(ADAPTER, "put"):
            item = {"partition": doc.partition, "kind": doc.kind, "key": doc.key}
            meta = text_common.meta_json(doc.meta)
            stored = [{**item, "n": row.n, "version": int(doc.version), "text": row.text, "words": _words(row.tokens),
                       "ntokens": len(row.tokens), "idents": row.idents, "scope": doc.scope, "parent": doc.parent,
                       "created_at": doc.created_at, "meta": meta} for row in text_common.rows(chunks)]

            def write(conn):
                held = conn.execute(self._sql_version, item).fetchone()
                if held is not None and held[0] > doc.version:
                    return
                conn.execute(self._sql_delete, item)
                conn.executemany(self._sql_insert, stored)

            self._db.write(overwriting(write))

    def remove(self, partition: str, kind: str, key: str) -> int:
        with metrics.adapter_call(ADAPTER, "remove"):
            item = {"partition": partition, "kind": kind, "key": key}
            return self._db.write(overwriting(lambda conn: conn.execute(self._sql_delete, item).rowcount))

    def remove_partition(self, partition: str) -> int:
        """In transactions of `delete_batch` chunks: the file has one writer,
        and every other write waits while one of them runs."""
        removed = 0
        asked = {"partition": partition, "count": self._delete_batch}
        with metrics.adapter_call(ADAPTER, "remove_partition"):
            while True:
                gone = self._db.write(overwriting(lambda conn: conn.execute(self._sql_delete_partition, asked).rowcount))
                removed += gone
                if gone < self._delete_batch:
                    break
            if removed:
                self._drop_deleted_words()
            return removed

    def erase_deleted(self, *, vacuum: bool = False) -> bool:
        """Takes what was deleted or replaced out of the file and out of its
        write-ahead log, that of other tables too. For the host's regular
        maintenance. SQLite can leave a copy of a row in the unused part of a
        page when it moves rows between pages: `vacuum` writes the whole file
        anew, and nothing deleted is left. For the time after a customer's data
        was deleted; every other write waits meanwhile. False when another
        connection was reading and the log could not be emptied: call it again."""
        with metrics.adapter_call(ADAPTER, "erase_deleted"):
            self._drop_deleted_words()
            conn = self._db.conn()
            if vacuum:
                conn.execute("VACUUM")
            return not conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]

    def _drop_deleted_words(self) -> None:
        def begin(conn) -> list[tuple[int]]:
            found = conn.execute(self._sql_due).fetchall()
            if not found:
                return []
            run = (2 + secrets.randbits(62),)
            conn.execute(self._sql_end, (1,))
            conn.execute(self._sql_begin, run)
            return [run] + [(step,) for step, in found if step != 1]

        done = self._db.write(overwriting(begin))
        if done:
            for index in self._word_indexes:
                if not self._rebuilt_if_small(index):
                    self._merge(index)
                    if not self._rebuilt_if_small(index):
                        self._merge(index)
            self._db.write(lambda conn: conn.executemany(self._sql_end, done))

    def _rebuilt_if_small(self, index: dict[str, str]) -> bool:
        def rebuild(conn) -> bool:
            if conn.execute(index["page"], (MERGE_PAGES,)).fetchone() is not None:
                return False
            conn.execute(index["rebuild"])
            return True

        return self._db.write(overwriting(rebuild))

    def _merge(self, index: dict[str, str]) -> None:
        """Every segment of a word index into one."""
        def one_row(conn) -> None:
            conn.execute(index["add_row"])
            conn.execute(index["delete_row"])

        def step(conn) -> int:
            before = conn.total_changes
            conn.execute(index["merge"], (pages,))
            return conn.total_changes - before

        self._db.write(overwriting(one_row))
        # A negative count puts every segment into the merge, a positive one goes on with it. A step that found nothing
        # to do changes one row, the command's own.
        pages = -MERGE_PAGES
        while self._db.write(overwriting(step)) > 1:
            pages = MERGE_PAGES

    # --- reads ---------------------------------------------------------------
    def search(self, partitions: Sequence[str], terms: Sequence[str], *, kinds: Optional[Sequence[str]] = None,
               scopes: Optional[Sequence[str]] = None, parents: Optional[Sequence[str]] = None, limit: int = 50,
               match_all: bool = True, identifier_words: Sequence[str] = (),
               keys: Optional[Sequence[str]] = None) -> list[TextHit]:
        with metrics.adapter_call(ADAPTER, "search"):
            asked = text_common.plan(terms, match_all, identifier_words)
            wanted = [text_common.wanted(values) for values in (kinds, scopes, parents, keys)]
            partitions = list(dict.fromkeys(partitions))
            if limit <= 0 or not partitions or any(w.nothing for w in wanted):
                return []
            inside, params = _in_partitions(partitions)
            params.update(_filters(*wanted))
            try:
                hits = self._word_hits(asked, inside, params, limit) if asked.phrases else []
                if asked.words and len(hits) < limit:
                    found = self._identifier_chunks(asked, inside, params, limit)
                    hits = text_common.identifier_hits(found, asked, hits, limit)
            except sqlite3.Error:
                # SQLite quotes the statement's text in some messages.
                raise TextIndexError("sqlite_text_search_failed") from None
            return hits

    def _word_hits(self, asked: text_common.Plan, inside: str, params: dict, limit: int) -> list[TextHit]:
        conn = self._db.conn()
        phrases = [_quoted(p.lexeme) + ("*" if p.prefix else "") for p in asked.phrases]
        posted = [json.loads(conn.execute(self._sql_posted, {"phrase": phrase}).fetchone()[0]) for phrase in phrases]
        matched = set().union(*posted)
        if not matched:
            return []
        if len(matched) <= self._most_scored:
            chunks, tokens = conn.execute(self._sql_searched % inside, params).fetchone()
            rows = conn.execute(self._sql_posted_rows % inside, {**params, "rowids": json.dumps(list(matched))}).fetchall()
        else:
            rows = conn.execute(self._sql_every_row % inside, params).fetchall()
            chunks, tokens = len(rows), sum(tokens for _, tokens, _ in rows)
        postings = _Postings(rows, posted, asked.least, chunks, tokens)
        needles = [" " + p.lexeme + ("" if p.prefix else " ") for p in asked.phrases]

        def offered(wanted: int, most: int) -> text_common.Offer:
            rowids = json.dumps(postings.offered(wanted, most))
            rows = conn.execute(self._sql_offered % inside, {**params, "rowids": rowids}).fetchall()
            candidates = [text_common.Candidate(ChunkRef(partition, kind, key, n), ntokens,
                                                tuple(words.count(needle) for needle in needles))
                          for partition, kind, key, n, ntokens, words in rows]
            return text_common.Offer(candidates, postings.matching, postings.chunks, postings.tokens, postings.holding)

        return text_common.word_hits(offered, self._stored, asked, limit, self._most_scored)

    def _identifier_chunks(self, asked: text_common.Plan, inside: str, params: dict, limit: int) -> list[StoredChunk]:
        params = {**params, "words": json.dumps(list(asked.words)), "count": limit}
        indexed = sorted((word for word in asked.words if len(word) >= TRIGRAM_CHARS), key=len)[-MATCHED_WORDS:]
        if indexed:
            params["match"] = " ".join(_quoted(word) for word in indexed)
            found = self._db.conn().execute(self._sql_idents % inside, params).fetchall()
        else:
            found = self._db.conn().execute(self._sql_idents_scan % inside, params).fetchall()
        return [text_common.stored_chunk(*row) for row in found]

    def chunks(self, partition: str, kind: str, key: str) -> list[StoredChunk]:
        with metrics.adapter_call(ADAPTER, "chunks"):
            found = self._db.conn().execute(self._sql_chunks, {"partition": partition, "kind": kind, "key": key})
            return [text_common.stored_chunk(*row) for row in found.fetchall()]

    def get(self, refs: Sequence[ChunkRef]) -> list[StoredChunk]:
        with metrics.adapter_call(ADAPTER, "get"):
            return self._stored(list(refs))

    def _stored(self, refs: Sequence[ChunkRef]) -> list[StoredChunk]:
        found: list[StoredChunk] = []
        distinct = list(dict.fromkeys(refs))
        for start in range(0, len(distinct), GET_BATCH):
            batch = json.dumps([[r.partition, r.kind, r.key, r.n] for r in distinct[start:start + GET_BATCH]])
            rows = self._db.conn().execute(self._sql_get, {"refs": batch}).fetchall()
            found.extend(text_common.stored_chunk(*row) for row in rows)
        return text_common.in_order(refs, found)

    def version(self, partition: str, kind: str, key: str) -> Optional[int]:
        with metrics.adapter_call(ADAPTER, "version"):
            row = self._db.conn().execute(self._sql_version, {"partition": partition, "kind": kind, "key": key}).fetchone()
            return None if row is None else int(row[0])

    def items(self, partition: str, kind: str, *, parent: Optional[str] = None, after: Optional[str] = None,
              limit: int = 500) -> list[tuple[str, int]]:
        params = {"partition": partition, "kind": kind, "parent": parent, "limit": max(0, int(limit))}
        with metrics.adapter_call(ADAPTER, "items"):
            if after is None:
                rows = self._db.conn().execute(self._sql_first_items, params)
            else:
                rows = self._db.conn().execute(self._sql_next_items, {**params, "after": after})
            return [(key, int(version)) for key, version in rows.fetchall()]

    def count(self, partition: str, kind: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "count"):
            return int(self._db.conn().execute(self._sql_count, {"partition": partition, "kind": kind}).fetchone()[0])
