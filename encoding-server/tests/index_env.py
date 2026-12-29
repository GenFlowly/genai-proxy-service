"""What the unified index's tests share: the services they need and the
library's own test helpers (encoding-library/tests).

The stores come from encoding-library/tests/services.sh. A test of a store
that is not there is skipped, unless RAG_REQUIRE_SERVICES=1: then it fails."""
import importlib.util
import os
import sys
import unittest
import uuid
from pathlib import Path

LIBRARY_TESTS = Path(__file__).resolve().parents[2] / "encoding-library" / "tests"
if str(LIBRARY_TESTS) not in sys.path:
    sys.path.append(str(LIBRARY_TESTS))

POSTGRES_DSN = os.environ.get("RAG_TEST_POSTGRES_DSN")
DYNAMODB_ENDPOINT = os.environ.get("RAG_TEST_DYNAMODB_ENDPOINT")
REQUIRED = os.environ.get("RAG_REQUIRE_SERVICES") == "1"


def _needs(there, reason: str):
    return (lambda test: test) if REQUIRED else unittest.skipUnless(there, reason)


needs_index_packages = _needs(importlib.util.find_spec("psycopg") and importlib.util.find_spec("pymilvus"),
                              "the packages of requirements-index.lock.txt are not installed")
needs_postgres = _needs(POSTGRES_DSN, "RAG_TEST_POSTGRES_DSN is not set (encoding-library/tests/services.sh)")
needs_dynamodb = _needs(DYNAMODB_ENDPOINT, "RAG_TEST_DYNAMODB_ENDPOINT is not set (encoding-library/tests/services.sh)")


class HostedPostgres:
    """A database like Supabase's: its `postgres` is no superuser, owns the
    database and makes roles, and the extensions have a schema of their own."""

    ADMIN = "hosted_admin"

    def __init__(self):
        import psycopg
        from psycopg.conninfo import make_conninfo

        self._connect, self._conninfo = psycopg.connect, make_conninfo
        self.name = f"index_{uuid.uuid4().hex[:12]}"
        self.superuser(f"""DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{self.ADMIN}') THEN
            CREATE ROLE {self.ADMIN} LOGIN CREATEROLE CREATEDB BYPASSRLS; END IF; END $$""", database="postgres")
        self.superuser(f"CREATE DATABASE {self.name} OWNER {self.ADMIN}", database="postgres")
        self.run(self.ADMIN, "CREATE SCHEMA extensions")

    def dsn(self, role: str) -> str:
        return self._conninfo(POSTGRES_DSN, user=role, dbname=self.name)

    def superuser(self, statement: str, *, database=None) -> None:
        with self._connect(self._conninfo(POSTGRES_DSN, dbname=database or self.name), autocommit=True) as conn:
            conn.execute(statement)

    def run(self, role: str, statement: str, params=None) -> list:
        with self._connect(self.dsn(role), autocommit=True) as conn:
            cursor = conn.execute(statement, params)
            return cursor.fetchall() if cursor.description else []

    def drop(self) -> None:
        self.superuser(f"DROP DATABASE {self.name} WITH (FORCE)", database="postgres")
