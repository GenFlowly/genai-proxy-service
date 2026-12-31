"""A throwaway schema in the Postgres a test run is given, for the text index tests."""
import os
import uuid

from encoding_library.adapters.postgres_text import DEFAULT_SCHEMA_TABLE, DEFAULT_TABLE, PostgresText

DSN_ENV = "RAG_TEST_POSTGRES_DSN"
SKIP_REASON = f"{DSN_ENV} is not set (docker run -e POSTGRES_PASSWORD=... -p <port>:5432 postgres:16)"
POOLER_DSN_ENV = "RAG_TEST_PGBOUNCER_DSN"
POOLER_SKIP_REASON = f"{POOLER_DSN_ENV} is not set (a PgBouncer in transaction mode in front of the server of {DSN_ENV})"


def postgres_dsn():
    return os.environ.get(DSN_ENV) or None


def pooler_dsn():
    """The same server and database as postgres_dsn(), behind a transaction pooler."""
    return postgres_dsn() and (os.environ.get(POOLER_DSN_ENV) or None)


class PostgresSandbox:
    """Its indexes connect to `dsn`; what it does itself goes to the server."""

    def __init__(self, dsn=None):
        self.dsn = dsn or postgres_dsn()
        self.schema = f"rag_{uuid.uuid4().hex[:12]}"
        self.table, self.schema_table = f"{self.schema}.{DEFAULT_TABLE}", f"{self.schema}.{DEFAULT_SCHEMA_TABLE}"
        self._indexes: list[PostgresText] = []

    def index(self, *, connect=None, dsn=None, **options) -> PostgresText:
        options = {"schema": self.schema, **options}
        index = PostgresText(connect, **options) if connect else PostgresText.from_dsn(dsn or self.dsn, **options)
        self._indexes.append(index)
        return index

    def execute(self, statement, params=None, *, every=False, client_side=False) -> list:
        """The rows; with `every`, a list of them for each statement of several.
        `client_side`: several statements with parameters, which the server does not take."""
        import psycopg

        with psycopg.connect(postgres_dsn(), autocommit=True) as conn:
            cursor = (psycopg.ClientCursor(conn) if client_side else conn.cursor()).execute(statement, params)
            results = [cursor.fetchall() if cursor.description else []]
            while cursor.nextset():
                results.append(cursor.fetchall() if cursor.description else [])
            return results if every else results[-1]

    def empty(self) -> None:
        self.execute(f"TRUNCATE {self.table}")

    def close(self) -> None:
        while self._indexes:
            self._indexes.pop().close()
        self.execute(f"DROP SCHEMA IF EXISTS {self.schema} CASCADE")
