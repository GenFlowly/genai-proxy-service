"""The text index in Postgres (the cloud's, on Supabase): a GIN index over the
partition, a tsvector of each chunk's tokens and its identifiers' trigrams.

Constraints:

* Tokens are cut in Python (text_common.index_tokens) and written as the
  tsvector's lexemes; to_tsvector is never called. Postgres's own parser
  splits `snake_case`, keeps `e-mail`, a URL and `file.name.ext` whole and
  drops what it takes for noise, none of which core.search.terms.tokens does;
  a tsvector built from the Python tokens answers a term query with exactly
  the semantics of the SQLite index. A tsquery is built the same way, from
  quoted lexemes, and travels as a bound parameter.
* A lexeme's positions are not places in the text: there is one per
  occurrence, so their number is the term's frequency in the chunk, up to
  text_common.MAX_TERM_FREQUENCY (a tsvector keeps 256 positions a lexeme).
* The word index answers with the chunks holding each phrase, how often, and
  the partitions' statistics; which chunks are offered is text_common's rule,
  written in SQL here, and the score is computed there. ts_rank is not used:
  it knows neither how rare a term is nor how long chunks are.
* The GIN index holds the partition too, as a one-element array, so a search
  reads the postings of its own partitions and not every customer's. A search
  asks for `ARRAY["partition"] && ...`, which means `"partition" = ANY(...)`
  and which only that index answers. The planner prices reading a tsvector at
  nothing: given any other index on the partition (one GIN index for the words
  and one for the identifiers, say) or a sequential scan, turned off for the
  search, it may read every row's tsvector instead of the words' postings.
* Rows are kept narrow: a row too long for a quarter of a page has its text and
  its tsvector moved out of line, and they are read back only for the chunks
  that are scored or returned.
* The GIN index has no pending list (fastupdate off): every search would read
  it whole.
* Text sorts by code point (COLLATE "C"), as SQLite's does.
* Connections are kept between calls (_postgres_connections), each call is one
  transaction or several, and the server may be behind a transaction pooler:
  no session state, no prepared statement, no LISTEN; locks, the statement
  timeout and the planner's settings are of the transaction.
* A call whose connection is lost is tried once more on a new one. A read
  changes nothing. A write lost before its COMMIT was sent did not happen; of
  one lost at its COMMIT nobody here can say, and the writes are such that
  this does not matter: a put leaves the item with the chunks it was given
  whether it runs once or twice, and changes nothing where a newer version
  has come in between; removing what is already gone removes nothing; the
  schema is made from the version its table says it has. A write of another
  process that lands between the two tries ran beside this call, so either
  may be the later one, as without a second try.
* The tables are in a schema of their own, never in `public`, which hosted
  databases open to other roles (Supabase's API serves it, and gives its roles
  every table made there). The role that runs ensure_schema owns them, and what
  the database's default privileges give anyone else is revoked where they are
  made. Row level security, on with no policy, is the second lock: a role that
  bypasses it (Supabase's service_role) is kept out by the first.
* A role granted SELECT, INSERT and DELETE on the chunks, and a policy, runs
  everything but ensure_schema: nothing is updated in place (README.md).
* An error carries a code and the SQLSTATE, never the driver's message: that
  quotes values, and a connection error quotes the DSN.
"""
import hashlib
from collections import Counter
from typing import Any, Callable, Optional, Sequence

from encoding_library.adapters import _postgres_connections as connections
from encoding_library.adapters import text_common
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core import metrics
from encoding_library.core.types import Chunk, ChunkRef, Doc, StoredChunk, TextHit

ADAPTER = "postgres_text"
DEFAULT_SCHEMA = "rag"
SHARED_SCHEMA = "public"
DEFAULT_TABLE = "rag_chunks"
DEFAULT_SCHEMA_TABLE = "rag_schema_version"
DEFAULT_CONNECT_TIMEOUT_S = 10
DEFAULT_STATEMENT_TIMEOUT_MS = 15_000
DEFAULT_DELETE_BATCH = 5_000
SCHEMA_VERSION = 1
TRIGRAM_EXTENSION = "pg_trgm"
VERIFIED_TLS = "verify-full"
# A server that went without a word is noticed by the network's own means, where the DSN does not say otherwise:
# in seconds, and for bytes it never acknowledged (Linux) in milliseconds.
DEAD_SERVER_OPTIONS = {"keepalives": 1, "keepalives_idle": 30, "keepalives_interval": 5, "keepalives_count": 3,
                       "tcp_user_timeout": 10_000}
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

CONNECTION_LOST = "connection_lost"

_RETRIABLE_STATES = frozenset({"40001", "40P01", "55P03", "57014", "57P01", "57P02", "57P03"})
# The server answers but is not the one to write to any more: it became a standby.
_ELSEWHERE_STATES = frozenset({"25006"})
_TRGM_STATES = frozenset({"42501", "0A000", "58P01", "42704"})

_COLUMNS = 'c."partition", c.kind, c."key", c.n, c.text, c.version, c.scope, c.parent, c.created_at, c.meta'
_ITEM = '"partition" = %(partition)s AND kind = %(kind)s AND "key" = %(key)s'
_IN_PARTITIONS = 'c."partition" = ANY(%(partitions)s::text[])'
# The same condition as _IN_PARTITIONS, as the GIN index answers it.
_POSTED_IN_PARTITIONS = 'ARRAY[c."partition"] && %(partitions)s::text[]'
_FILTER = (
    "(%(kinds)s::text[] IS NULL OR c.kind = ANY(%(kinds)s::text[]))"
    " AND (%(scopes)s::text[] IS NULL OR c.scope = ANY(%(scopes)s::text[]) OR (%(scope_null)s::bool AND c.scope IS NULL))"
    " AND (%(parents)s::text[] IS NULL OR c.parent = ANY(%(parents)s::text[])"
    " OR (%(parent_null)s::bool AND c.parent IS NULL))"
    ' AND (%(keys)s::text[] IS NULL OR c."key" = ANY(%(keys)s::text[]))'
)
# A partition's chunks from the newest on, undated last.
_NEWEST_FIRST = ('c.created_at COLLATE "C" DESC NULLS LAST, c."partition" COLLATE "C", c.kind COLLATE "C",'
                 ' c."key" COLLATE "C", c.n')
_TIMEOUT = "SELECT set_config('statement_timeout', %s, true)"
_SEARCH_SETTINGS = _TIMEOUT + ", set_config('enable_seqscan', 'off', true), set_config('jit', 'off', true)"


# Who else holds a privilege on what was just made, as REVOKE names them.
_GRANTEE = "SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)::text) END"
_OTHERS = {
    "SCHEMA": _GRANTEE + " FROM pg_namespace o, aclexplode(o.nspacl) a WHERE o.nspname = %s AND a.grantee <> o.nspowner",
    "TABLE": _GRANTEE + " FROM pg_class o, aclexplode(o.relacl) a WHERE o.oid = %s::regclass AND a.grantee <> o.relowner",
}


def _migrations(schema: str, name: str, trigram_ops: str) -> tuple[tuple[int, tuple[str, ...]], ...]:
    table = f"{schema}.{name}"  # an index is in its table's schema, and its name says none
    return ((1, (
        f"""CREATE TABLE {table} (
            "partition" text NOT NULL,
            kind        text NOT NULL,
            "key"       text NOT NULL,
            n           integer NOT NULL,
            version     bigint NOT NULL,
            text        text NOT NULL,
            tsv         tsvector NOT NULL,
            ntokens     integer NOT NULL,
            idents      text NOT NULL,
            scope       text,
            parent      text,
            created_at  text,
            meta        jsonb NOT NULL,
            PRIMARY KEY ("partition", kind, "key", n)
        ) WITH (toast_tuple_target = 128)""",
        f"ALTER TABLE {table} ALTER COLUMN tsv SET STORAGE EXTERNAL",
        f'CREATE INDEX {name}_posted ON {table} USING gin ((ARRAY["partition"]), tsv, idents {trigram_ops})'
        " WITH (fastupdate = off)",
        f'CREATE INDEX {name}_partition_kind ON {table} ("partition", kind) INCLUDE (ntokens)',
        f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY",
    )),)


def _lexeme(lexeme: str) -> str:
    return "'" + lexeme.replace("\\", "\\\\").replace("'", "''") + "'"


def _phrase(phrase: text_common.Phrase) -> str:
    return _lexeme(phrase.lexeme) + (":*" if phrase.prefix else "")


def tsvector(tokens: Sequence[str]) -> str:
    """The tokens as a tsvector's text: each lexeme with one position per occurrence."""
    return " ".join(_lexeme(lexeme) + ":" + ",".join(str(p) for p in range(1, min(count, text_common.MAX_TERM_FREQUENCY) + 1))
                    for lexeme, count in Counter(tokens).items())


def _offer_statement(table: str, asked: text_common.Plan) -> tuple[str, dict]:
    """The statement that answers a search with its candidates (text_common),
    one row each: key, tokens, how often it holds each phrase; and in every row
    how many chunks match, the partitions' chunks and tokens, and the chunks
    holding each phrase. A row is known by its ctid until the statement ends.
    Only the rows the filters let through leave `posted`; the others are counted."""
    params: dict = {"least": asked.least, "exact": [p.lexeme for p in asked.phrases if not p.prefix],
                    "typed": next((p.lexeme for p in asked.phrases if p.prefix), None)}
    posted, frequencies = [], []
    for index, phrase in enumerate(asked.phrases):
        params[f"query_{index}"], params[f"lexeme_{index}"] = _phrase(phrase), phrase.lexeme
        posted.append(f"SELECT {index} AS i, count(*) AS holding, array_agg(c.ctid) FILTER (WHERE {_FILTER}) AS ids"
                      f" FROM {table} c WHERE {_POSTED_IN_PARTITIONS} AND c.tsv @@ %(query_{index})s::tsquery")
        holds = f"starts_with(l.lexeme, %(lexeme_{index})s::text)" if phrase.prefix else f"l.lexeme = %(lexeme_{index})s::text"
        frequencies.append(f"coalesce(sum(cardinality(l.positions)) FILTER (WHERE {holds}), 0)::int")
    # A chunk is posted once under a phrase: one phrase has nothing to group.
    held = "SELECT u.id, 1::bigint AS bits" if len(posted) == 1 else "SELECT u.id, bit_or(1::bigint << posted.i) AS bits"
    group = "" if len(posted) == 1 else " GROUP BY u.id"
    return f"""
        WITH posted AS MATERIALIZED ({' UNION ALL '.join(posted)}),
        held AS MATERIALIZED (
            {held} FROM posted CROSS JOIN unnest(posted.ids) AS u(id){group}
        ), tally AS MATERIALIZED (
            SELECT bits, count(*) AS chunks FROM held GROUP BY bits
        ), searched AS MATERIALIZED (
            SELECT count(*) AS chunks, coalesce(sum(c.ntokens), 0)::bigint AS tokens FROM {table} c WHERE {_IN_PARTITIONS}
        ), tier AS MATERIALIZED (
            SELECT tally.bits, tally.chunks, count(*) AS terms, sum(searched.chunks - posted.holding) AS rarity
            FROM tally JOIN posted ON (tally.bits >> posted.i) & 1 = 1 CROSS JOIN searched
            GROUP BY tally.bits, tally.chunks HAVING count(*) >= %(least)s::int
        ), ahead AS MATERIALIZED (
            SELECT bits, terms, rarity,
                   coalesce(sum(chunks) OVER (ORDER BY terms DESC RANGE UNBOUNDED PRECEDING EXCLUDE GROUP), 0) AS more_terms,
                   coalesce(sum(chunks) OVER (ORDER BY terms DESC, rarity DESC RANGE UNBOUNDED PRECEDING EXCLUDE GROUP), 0)
                       AS better
            FROM tier
        ), offered AS MATERIALIZED (
            SELECT held.id
            FROM ahead JOIN held ON held.bits = ahead.bits JOIN {table} c ON c.ctid = held.id
            WHERE ahead.more_terms < %(wanted)s::bigint AND ahead.better < %(most)s::bigint
            ORDER BY ahead.terms DESC, ahead.rarity DESC, {_NEWEST_FIRST}
            LIMIT %(most)s::bigint
        )
        SELECT c."partition", c.kind, c."key", c.n, c.ntokens,
               (SELECT ARRAY[{', '.join(frequencies)}] FROM unnest(c.tsv) AS l(lexeme, positions, weights)
                WHERE l.lexeme = ANY(%(exact)s::text[])
                      OR (%(typed)s::text IS NOT NULL AND starts_with(l.lexeme, %(typed)s::text))),
               (SELECT sum(tier.chunks)::bigint FROM tier), searched.chunks, searched.tokens,
               ARRAY(SELECT posted.holding FROM posted ORDER BY posted.i)
        FROM offered JOIN {table} c ON c.ctid = offered.id CROSS JOIN searched""", params


def _like(word: str) -> str:
    return "%" + word.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _lock_key(*parts: str) -> int:
    digest = hashlib.sha256("\x1f".join(parts).encode("utf-8", "surrogatepass")).digest()
    return int.from_bytes(digest[:8], "big", signed=True)


def _array(wanted: text_common.Wanted) -> Optional[list[str]]:
    return None if wanted.values is None else list(wanted.values)


def _failure(error: Exception, code: str) -> TextIndexError:
    state = error.sqlstate
    if state:
        return TextIndexError(f"{code}_{state}", retriable=(state in _RETRIABLE_STATES or state in _ELSEWHERE_STATES
                                                            or state.startswith("08")))
    return TextIndexError(code, retriable=_is_connection_lost(error))


def _is_connection_lost(error: Exception) -> bool:
    """An operational error without a state is not the server's answer but the
    want of one; the driver may still call the connection open."""
    from psycopg import OperationalError

    return error.sqlstate in _ELSEWHERE_STATES if error.sqlstate else isinstance(error, OperationalError)


class _ConnectionLost(Exception):
    """The connection ended under a call. `failure` is what the call fails with if it is not tried again."""

    def __init__(self, failure: TextIndexError):
        super().__init__(failure.code)
        self.failure = failure


def _local(host: str) -> bool:
    return host in LOCAL_HOSTS or host.startswith("/")


class PostgresText:
    def __init__(self, connect: Callable[[], Any], *, schema: str = DEFAULT_SCHEMA, table: str = DEFAULT_TABLE,
                 schema_table: str = DEFAULT_SCHEMA_TABLE, statement_timeout_ms: int = DEFAULT_STATEMENT_TIMEOUT_MS,
                 delete_batch: int = DEFAULT_DELETE_BATCH, most_scored: int = text_common.DEFAULT_MOST_SCORED,
                 max_connections: int = connections.DEFAULT_MAX_CONNECTIONS,
                 wait_seconds: float = connections.DEFAULT_WAIT_SECONDS,
                 idle_seconds: float = connections.DEFAULT_IDLE_SECONDS,
                 max_age_seconds: float = connections.DEFAULT_MAX_AGE_SECONDS):
        """`connect` opens a new connection each time it is called; the
        connections are this object's, kept as _postgres_connections says.
        `schema` holds both tables; `schema_table` says their version."""
        if schema == SHARED_SCHEMA:
            raise ValueError("the text index needs a schema of its own: other roles may read what is in public")
        self._connections = connections.Connections(connect, max_connections=max_connections, wait_seconds=wait_seconds,
                                                    idle_seconds=idle_seconds, max_age_seconds=max_age_seconds)
        self._schema, self._name = text_common.table_name(schema), text_common.table_name(table)
        self._table = f"{self._schema}.{self._name}"
        self._schema_table = f"{self._schema}.{text_common.table_name(schema_table)}"
        self._statement_timeout_ms = int(statement_timeout_ms)
        self._delete_batch = max(1, int(delete_batch))
        self._most_scored = int(most_scored)
        t = self._table
        self._sql_version = f"SELECT version FROM {t} WHERE {_ITEM} LIMIT 1"
        self._sql_delete = f"DELETE FROM {t} WHERE {_ITEM}"
        self._sql_delete_partition = (
            f'DELETE FROM {t} WHERE "partition" = %(partition)s AND (kind, "key", n) IN'
            f' (SELECT kind, "key", n FROM {t} WHERE "partition" = %(partition)s LIMIT %(count)s)')
        self._sql_any_left = f'SELECT EXISTS (SELECT 1 FROM {t} WHERE "partition" = %(partition)s)'
        self._sql_insert = (
            f'INSERT INTO {t} ("partition", kind, "key", n, version, text, tsv, ntokens, idents, scope, parent,'
            " created_at, meta)"
            " SELECT %(partition)s, %(kind)s, %(key)s, u.n, %(version)s, u.text, u.tsv::tsvector, u.ntokens, u.idents,"
            " %(scope)s, %(parent)s, %(created_at)s, %(meta)s::jsonb"
            " FROM unnest(%(n)s::int[], %(text)s::text[], %(tsv)s::text[], %(ntokens)s::int[], %(idents)s::text[])"
            " AS u(n, text, tsv, ntokens, idents)")
        self._sql_chunks = f"SELECT {_COLUMNS} FROM {t} c WHERE c.{_ITEM} ORDER BY c.n"
        self._sql_get = (
            f"SELECT {_COLUMNS} FROM unnest(%(partitions)s::text[], %(kinds)s::text[], %(keys)s::text[], %(ns)s::int[])"
            f' AS r(partition, kind, key, n) JOIN {t} c ON c."partition" = r.partition AND c.kind = r.kind'
            ' AND c."key" = r.key AND c.n = r.n')
        self._sql_count = (f'SELECT count(*) FROM {t} c WHERE c."partition" = %(partition)s'
                           " AND (%(kind)s::text IS NULL OR c.kind = %(kind)s::text)")
        page = (f'SELECT "key", max(version) FROM {t} WHERE "partition" = %(partition)s AND kind = %(kind)s'
                " AND (%(parent)s::text IS NULL OR parent = %(parent)s::text)")
        order = ' GROUP BY "key" ORDER BY "key" LIMIT %(limit)s'
        self._sql_first_items = page + order
        self._sql_next_items = page + ' AND "key" > %(after)s' + order
        self._sql_idents = (
            f"SELECT {_COLUMNS} FROM {t} c WHERE c.idents LIKE %(longest)s AND c.idents LIKE ALL(%(patterns)s::text[])"
            f" AND {_POSTED_IN_PARTITIONS} AND {_FILTER} ORDER BY {_NEWEST_FIRST} LIMIT %(count)s")

    @classmethod
    def from_dsn(cls, dsn: str, *, connect_timeout: int = DEFAULT_CONNECT_TIMEOUT_S, **options) -> "PostgresText":
        """A PostgresText that connects to the DSN. A DSN to anything but this
        machine must ask for sslmode=verify-full."""
        from psycopg import Error
        from psycopg.conninfo import conninfo_to_dict

        try:
            asked = conninfo_to_dict(dsn)
        except Error:
            raise TextIndexError("postgres_dsn_invalid") from None
        # hostaddr, where given, is what is connected to.
        hosts = [host for name in ("host", "hostaddr") for host in str(asked.get(name) or "").split(",") if host]
        if asked.get("sslmode") != VERIFIED_TLS and not (hosts and all(_local(host) for host in hosts)):
            raise TextIndexError("postgres_dsn_not_verify_full")

        kept_alive = {name: value for name, value in DEAD_SERVER_OPTIONS.items() if name not in asked}

        def connect():
            import psycopg

            return psycopg.connect(dsn, connect_timeout=connect_timeout, prepare_threshold=None, autocommit=True, **kept_alive)

        return cls(connect, **options)

    # --- connections ---------------------------------------------------------
    def close(self) -> None:
        """Ends the connections; the index is not used after."""
        self._connections.close()

    def _call(self, operation: str, work: Callable[[Any], Any], settings: str = _TIMEOUT) -> Any:
        """What work(conn) returns, run in one transaction."""
        with metrics.adapter_call(ADAPTER, operation):
            return self._transaction(operation, work, settings)

    def _transaction(self, operation: str, work: Callable[[Any], Any], settings: str = _TIMEOUT) -> Any:
        """`work` runs twice when its connection is lost: every work here may
        (the module's docstring). The driver's errors leave as codes."""
        try:
            return self._once(work, settings)
        except _ConnectionLost:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation=operation, code=CONNECTION_LOST)
        try:
            return self._once(work, settings, fresh=True)
        except _ConnectionLost as lost:
            raise lost.failure from None

    def _once(self, work: Callable[[Any], Any], settings: str, *, fresh: bool = False) -> Any:
        from psycopg import Error

        with self._connections.one(fresh=fresh) as conn:
            try:
                with conn.transaction():
                    try:
                        conn.execute(settings, (str(self._statement_timeout_ms),))
                        return work(conn)
                    except Error as e:
                        if _is_connection_lost(e):
                            # Else the driver sends it a ROLLBACK, and logs whose connection it was when that fails.
                            conn.close()
                        raise
            except Error as e:
                failure = _failure(e, "postgres_failed")
                if not (conn.closed or _is_connection_lost(e)):
                    raise failure from None
                conn.close()
                raise _ConnectionLost(failure) from None

    # --- schema --------------------------------------------------------------
    def ensure_schema(self) -> None:
        """The index's table at SCHEMA_VERSION, each migration applied once,
        by one process at a time. A table a later version migrated is refused.
        Only this call's role may use what it makes, whatever the database's
        default privileges say; what is granted afterwards is left alone."""
        from psycopg import Error

        def work(conn):
            conn.execute("SELECT pg_advisory_xact_lock(%s)", (_lock_key("schema", self._schema),))
            if conn.execute("SELECT 1 FROM pg_namespace WHERE nspname = %s", (self._schema,)).fetchone() is None:
                conn.execute(f"CREATE SCHEMA {self._schema}")
                self._keep_from_others(conn, "SCHEMA", self._schema)
            if conn.execute("SELECT to_regclass(%s)", (self._schema_table,)).fetchone()[0] is None:
                conn.execute(f"CREATE TABLE {self._schema_table} (name text PRIMARY KEY, version integer NOT NULL)")
                conn.execute(f"ALTER TABLE {self._schema_table} ENABLE ROW LEVEL SECURITY")
                self._keep_from_others(conn, "TABLE", self._schema_table)
            read = f"SELECT version FROM {self._schema_table} WHERE name = %s"
            record = (f"INSERT INTO {self._schema_table} (name, version) VALUES (%s, %s)"
                      " ON CONFLICT (name) DO UPDATE SET version = excluded.version")
            row = conn.execute(read, (self._name,)).fetchone()
            current = int(row[0]) if row else 0
            if current > SCHEMA_VERSION:
                raise TextIndexError("text_schema_too_new")
            if current == SCHEMA_VERSION:
                return
            try:
                with conn.transaction():
                    trigram_ops = self._trigram_ops(conn)
            except Error as e:
                if e.sqlstate in _TRGM_STATES:
                    raise TextIndexError("postgres_trgm_unavailable") from None
                raise
            for version, statements in _migrations(self._schema, self._name, trigram_ops):
                if version > current:
                    for statement in statements:
                        conn.execute(statement)
                    conn.execute(record, (self._name, version))
            if current == 0:
                self._keep_from_others(conn, "TABLE", self._table)

        self._call("ensure_schema", work)

    @staticmethod
    def _keep_from_others(conn, kind: str, name: str) -> None:
        others = [who for who, in conn.execute(_OTHERS[kind], (name,)).fetchall()]
        if others:
            conn.execute(f"REVOKE ALL ON {kind} {name} FROM {', '.join(others)}")

    @staticmethod
    def _trigram_ops(conn) -> str:
        """pg_trgm's operator class by its schema's name: the extension is not always on the search path."""
        where = ("SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace"
                 " WHERE e.extname = %s")
        row = conn.execute(where, (TRIGRAM_EXTENSION,)).fetchone()
        if row is None:
            conn.execute(f"CREATE EXTENSION IF NOT EXISTS {TRIGRAM_EXTENSION}")
            row = conn.execute(where, (TRIGRAM_EXTENSION,)).fetchone()
        return '"' + row[0].replace('"', '""') + '".gin_trgm_ops'

    # --- writes --------------------------------------------------------------
    def put(self, doc: Doc, chunks: Sequence[Chunk]) -> None:
        stored = text_common.rows(chunks)
        item = {"partition": doc.partition, "kind": doc.kind, "key": doc.key}
        values = {**item, "version": int(doc.version), "scope": doc.scope, "parent": doc.parent,
                  "created_at": doc.created_at, "meta": text_common.meta_json(doc.meta),
                  "n": [row.n for row in stored], "text": [row.text for row in stored],
                  "tsv": [tsvector(row.tokens) for row in stored], "ntokens": [len(row.tokens) for row in stored],
                  "idents": [row.idents for row in stored]}

        def work(conn):
            # Two writers of one item take turns, so the older version never lands last.
            conn.execute("SELECT pg_advisory_xact_lock(%s)", (_lock_key(self._table, doc.partition, doc.kind, doc.key),))
            held = conn.execute(self._sql_version, item).fetchone()
            if held is not None and held[0] > doc.version:
                return
            conn.execute(self._sql_delete, item)
            if stored:
                conn.execute(self._sql_insert, values)

        self._call("put", work)

    def remove(self, partition: str, kind: str, key: str) -> int:
        removed = [0]

        def work(conn):
            conn.execute("SELECT pg_advisory_xact_lock(%s)", (_lock_key(self._table, partition, kind, key),))
            removed.append(conn.execute(self._sql_delete, {"partition": partition, "kind": kind, "key": key}).rowcount)

        self._call("remove", work)
        # A second try finds nothing when the first one did happen.
        return max(removed)

    def remove_partition(self, partition: str) -> int:
        """In transactions of `delete_batch` chunks. The count leaves out a
        batch whose connection was lost at its COMMIT, if it did happen."""
        asked = {"partition": partition, "count": self._delete_batch}

        def batch(conn):
            gone = conn.execute(self._sql_delete_partition, asked).rowcount
            # A batch another writer took rows from is short without being the last.
            return gone, conn.execute(self._sql_any_left, asked).fetchone()[0]

        removed, left = 0, True
        with metrics.adapter_call(ADAPTER, "remove_partition"):
            while left:
                gone, left = self._transaction("remove_partition", batch)
                removed += gone
        return removed

    # --- reads ---------------------------------------------------------------
    def _rows(self, operation: str, statement: str, params: dict) -> list:
        return self._call(operation, lambda conn: conn.execute(statement, params).fetchall())

    def search(self, partitions: Sequence[str], terms: Sequence[str], *, kinds: Optional[Sequence[str]] = None,
               scopes: Optional[Sequence[str]] = None, parents: Optional[Sequence[str]] = None, limit: int = 50,
               match_all: bool = True, identifier_words: Sequence[str] = (),
               keys: Optional[Sequence[str]] = None) -> list[TextHit]:
        asked = text_common.plan(terms, match_all, identifier_words)
        kinds, scopes, parents, keys = (text_common.wanted(values) for values in (kinds, scopes, parents, keys))
        partitions = list(dict.fromkeys(partitions))
        if limit <= 0 or not partitions or any(wanted.nothing for wanted in (kinds, scopes, parents, keys)):
            metrics.count(metrics.ADAPTER_CALLS, adapter=ADAPTER, operation="search")
            return []
        filters = {"partitions": partitions, "kinds": _array(kinds), "scopes": _array(scopes),
                   "scope_null": scopes.null, "parents": _array(parents), "parent_null": parents.null, "keys": _array(keys)}

        def work(conn):
            hits = self._word_hits(conn, asked, filters, limit) if asked.phrases else []
            if asked.words and len(hits) < limit:
                hits = text_common.identifier_hits(self._identifier_chunks(conn, asked, filters, limit), asked, hits, limit)
            return hits

        return self._call("search", work, _SEARCH_SETTINGS)

    def _word_hits(self, conn, asked: text_common.Plan, filters: dict, limit: int) -> list[TextHit]:
        statement, params = _offer_statement(self._table, asked)
        params.update(filters)

        def offered(wanted: int, most: int) -> text_common.Offer:
            rows = conn.execute(statement, {**params, "wanted": wanted, "most": most}).fetchall()
            if not rows:
                return text_common.Offer((), 0, 0, 0, ())
            candidates = [text_common.Candidate(ChunkRef(partition, kind, key, n), ntokens, tuple(frequencies))
                          for partition, kind, key, n, ntokens, frequencies, *_ in rows]
            return text_common.Offer(candidates, *rows[0][6:])

        return text_common.word_hits(offered, lambda refs: self._stored(conn, refs), asked, limit, self._most_scored)

    def _identifier_chunks(self, conn, asked: text_common.Plan, filters: dict, limit: int) -> list[StoredChunk]:
        params = {**filters, "longest": _like(max(asked.words, key=len)), "patterns": [_like(w) for w in asked.words],
                  "count": limit}
        return [text_common.stored_chunk(*row) for row in conn.execute(self._sql_idents, params).fetchall()]

    def chunks(self, partition: str, kind: str, key: str) -> list[StoredChunk]:
        found = self._rows("chunks", self._sql_chunks, {"partition": partition, "kind": kind, "key": key})
        return [text_common.stored_chunk(*row) for row in found]

    def get(self, refs: Sequence[ChunkRef]) -> list[StoredChunk]:
        refs = list(refs)
        if not refs:
            metrics.count(metrics.ADAPTER_CALLS, adapter=ADAPTER, operation="get")
            return []
        return self._call("get", lambda conn: self._stored(conn, refs))

    def _stored(self, conn, refs: Sequence[ChunkRef]) -> list[StoredChunk]:
        distinct = list(dict.fromkeys(refs))
        params = {"partitions": [r.partition for r in distinct], "kinds": [r.kind for r in distinct],
                  "keys": [r.key for r in distinct], "ns": [int(r.n) for r in distinct]}
        found = [text_common.stored_chunk(*row) for row in conn.execute(self._sql_get, params).fetchall()]
        return text_common.in_order(refs, found)

    def version(self, partition: str, kind: str, key: str) -> Optional[int]:
        rows = self._rows("version", self._sql_version, {"partition": partition, "kind": kind, "key": key})
        return int(rows[0][0]) if rows else None

    def items(self, partition: str, kind: str, *, parent: Optional[str] = None, after: Optional[str] = None,
              limit: int = 500) -> list[tuple[str, int]]:
        params = {"partition": partition, "kind": kind, "parent": parent, "limit": max(0, int(limit)), "after": after}
        statement = self._sql_first_items if after is None else self._sql_next_items
        return [(key, int(version)) for key, version in self._rows("items", statement, params)]

    def count(self, partition: str, kind: Optional[str] = None) -> int:
        return int(self._rows("count", self._sql_count, {"partition": partition, "kind": kind})[0][0])
