"""Makes the text index's tables, on every deploy: the custom resource of
encoding-server-cdk's IndexLambdaStack calls it, and the owner may, by hand.
Nothing else does, and no request reaches it.

It signs in as the tables' owner (postgres/setup.sql), whose secret only this
Lambda's role reads, and gives the writing and the searching role their rights
(postgres/grants.sql).

A secret without a value is no failure: the deploy goes on and says so, and
the next one, or a call by hand, makes the tables. Any other failure fails the
deploy, by its code. While the stack rolls back nothing is done: older code
does not know a newer table, and a failure here would leave the stack stuck.
"""
import logging
from pathlib import Path

from encoding_library.adapters.postgres_text import PostgresText
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.observability import configure_observability, count, setup_logging

from services import index_text
from services.content_logging import default_log_level

setup_logging("encoding-server", level=default_log_level())
configure_observability("encoding-server")
logger = logging.getLogger(__name__)

GRANTS = Path(__file__).resolve().parent.parent / "postgres" / "grants.sql"
# A migration of a large table takes longer than any search may.
STATEMENT_TIMEOUT_MS = 5 * 60 * 1000


def _rolling_back(event) -> bool:
    if not event.get("StackId"):
        return False
    import boto3

    stacks = boto3.client("cloudformation").describe_stacks(StackName=event["StackId"])["Stacks"]
    return "ROLLBACK" in stacks[0]["StackStatus"]


def _grant(dsn: str) -> None:
    import psycopg

    try:
        with psycopg.connect(dsn, prepare_threshold=None, connect_timeout=10) as conn:
            conn.execute("SELECT set_config('lock_timeout', '10s', true)")
            conn.execute(GRANTS.read_text())
    except psycopg.Error as e:
        raise TextIndexError(f"postgres_grants_failed_{e.sqlstate or 'connection'}") from None


def ensure_schema(dsn: str) -> None:
    text = PostgresText.from_dsn(dsn, max_connections=1, statement_timeout_ms=STATEMENT_TIMEOUT_MS)
    try:
        text.ensure_schema()
    finally:
        text.close()
    _grant(dsn)


def _result(result: str) -> dict:
    count("index_schema_total", result=result)
    logger.warning("index_schema result=%s", result)
    return {"Data": {"result": result}}


def handler(event, context):
    event = event or {}
    if event.get("RequestType") == "Delete":
        return {}
    if _rolling_back(event):
        return _result("rolling_back")
    try:
        dsn = index_text.load_config().postgres_dsn
    except index_text.NotConfigured:
        return _result("not_configured")
    ensure_schema(dsn)
    return _result("ready")
