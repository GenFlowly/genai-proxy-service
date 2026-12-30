"""The Postgres text index of the unified index, reached with what a Secrets
Manager secret holds.

The secret's value is JSON: `dsn`, a postgresql:// address with
sslmode=verify-full, and `sslRootCert`, the PEM text of the CA that signed the
server's certificate (Supabase's is not a public one). It is read at run time
only: the Lambda's environment names the secret and never holds its value.

encoding-server-cdk creates the secrets empty and the owner fills them in
(postgres/README.md). Until then an index is not configured (NotConfigured),
which each Lambda answers in its own way.
"""
import json
import os
import stat
import tempfile
from typing import Optional

from encoding_library.adapters.postgres_text import PostgresText
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core.config import RagConfig

SECRET_ENV = "INDEX_POSTGRES_SECRET_ID"
WORKER, INDEXER = "worker", "indexer"


class NotConfigured(RuntimeError):
    """The secret that says where the text index is has no value yet."""
    code = "index_postgres_not_configured"

    def __init__(self):
        super().__init__(self.code)


def _secret_value(secret_id: str, client=None) -> str:
    import boto3

    client = client or boto3.client("secretsmanager")
    try:
        value = client.get_secret_value(SecretId=secret_id).get("SecretString")
    except client.exceptions.ResourceNotFoundException:
        raise NotConfigured() from None
    if not value or not value.strip():
        raise NotConfigured()
    return value


def _private_file(pem: str) -> str:
    """The CA's PEM in a file only this process can read, as libpq wants it."""
    path = os.path.join(tempfile.mkdtemp(prefix="index-ca-"), "root.crt")
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, stat.S_IRUSR | stat.S_IWUSR), "w") as f:
        f.write(pem)
    return path


def dsn_of(value: str) -> str:
    """The address in a secret's value, with its CA. The errors quote nothing of it."""
    from psycopg import Error
    from psycopg.conninfo import make_conninfo

    try:
        secret = json.loads(value)
        dsn, pem = secret["dsn"], secret.get("sslRootCert")
    except (ValueError, KeyError, TypeError, AttributeError):
        raise TextIndexError("postgres_secret_invalid") from None
    if not isinstance(dsn, str) or not dsn.strip() or not isinstance(pem, (str, type(None))):
        raise TextIndexError("postgres_secret_invalid")
    if not (pem or "").strip():
        return dsn
    try:
        return make_conninfo(dsn, sslrootcert=_private_file(pem))
    except Error:
        raise TextIndexError("postgres_dsn_invalid") from None


def load_config(*, client=None) -> RagConfig:
    """The environment's RAG_* settings, with the address of the secret it names."""
    secret_id = os.environ.get(SECRET_ENV, "").strip()
    if not secret_id:
        raise NotConfigured()
    return RagConfig.from_env({**os.environ, "RAG_POSTGRES_DSN": dsn_of(_secret_value(secret_id, client))})


def open_text(config: RagConfig) -> PostgresText:
    """The text index. Nothing connects before its first call. An address
    that does not have the server verified is refused."""
    return PostgresText.from_dsn(
        config.postgres_dsn, max_connections=config.postgres_max_connections,
        wait_seconds=config.postgres_wait_seconds, idle_seconds=config.postgres_idle_seconds,
        max_age_seconds=config.postgres_max_age_seconds)


def stage() -> str:
    return os.environ["APP_ENV"]


def sign_in(dsn: str, who: str) -> Optional[float]:
    """Notes in the database that this stage's WORKER or INDEXER has signed in,
    by the database's own clock (postgres/grants.sql). Answers how many
    seconds ago its INDEXER did last, or None for never."""
    import psycopg

    try:
        with psycopg.connect(dsn, prepare_threshold=None, connect_timeout=10) as conn:
            conn.execute("SELECT set_config('statement_timeout', '10s', true)")
            conn.execute("INSERT INTO rag.rag_sign_ins (stage, who, at) VALUES (%s, %s, now())"
                         " ON CONFLICT (stage, who) DO UPDATE SET at = excluded.at", (stage(), who))
            row = conn.execute("SELECT extract(epoch FROM now() - at) FROM rag.rag_sign_ins WHERE stage = %s AND who = %s",
                               (stage(), INDEXER)).fetchone()
    except psycopg.Error as e:
        raise TextIndexError(f"postgres_sign_in_failed_{e.sqlstate or 'connection'}") from None
    return float(row[0]) if row else None
