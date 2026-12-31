"""Makes the text index's tables, on every deploy: the custom resource of
encoding-server-cdk's IndexLambdaStack calls it. Nothing else does, and no
request reaches it.

It signs in as the Lambdas' role, which owns the tables (postgres/setup.sql),
and gives the searching role its rights (postgres/grants.sql).

A parameter that is not there is no failure: the deploy goes on and says so,
and the next one makes the tables. Any other failure fails the deploy, by its
code. While the stack rolls back nothing is done: older code does not know a
newer table, and a failure here would leave the stack stuck.
"""
import logging
import time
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
# The deploy that gives this Lambda its rights calls it seconds later, before IAM applies them everywhere.
GRANT_ATTEMPTS = 10
GRANT_WAIT_SECONDS = 6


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


def _dsn() -> str:
    for attempt in range(GRANT_ATTEMPTS):
        try:
            return index_text.load_config().postgres_dsn
        except Exception as e:
            code = (getattr(e, "response", None) or {}).get("Error", {}).get("Code")
            if code != "AccessDeniedException" or attempt == GRANT_ATTEMPTS - 1:
                raise
            time.sleep(GRANT_WAIT_SECONDS)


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
        dsn = _dsn()
    except index_text.NotConfigured:
        return _result("not_configured")
    ensure_schema(dsn)
    return _result("ready")
