"""What of an account exists only on this Mac, for the window that asks before
its data here goes (UA-829). Every way a row fails to reach the cloud leaves
something to count: a mark in `sync_marks`, pending or refused; a file in
`blob_sync` that isn't uploaded; a memory operation or a day of usage the cloud
hasn't taken; a draft, which no push has a place for. A coding job counts once,
whatever of it waits, and so does a memory.

Not counted: what a person never loses with it, or never put in the account.
That is the earlier versions of an item (the cloud keeps its own), the saved
Try it runs, and a bundled agent's preferences, which are this Mac's.
"""
import logging
from typing import Optional

from hosts.mac.sync import jobs, memory_ops, usage
from hosts.mac.sync.blobs import BlobMarks
from hosts.mac.sync.state import JOB_TABLES, VERSIONED_TABLES
from ports.storage import TABLE_KEYS

logger = logging.getLogger(__name__)

DRAFTS = "SELECT tbl, pk FROM items WHERE account_id = ? AND tbl = 'EntityVersions' AND substr(pk, -6) = '#DRAFT'"
_VERSIONED = ", ".join(f"'{table}'" for table in VERSIONED_TABLES)
MARKED_ROWS = f"""SELECT tbl, pk FROM sync_marks AS m WHERE account_id = ? AND tbl NOT IN ({_VERSIONED}) AND EXISTS (
    SELECT 1 FROM items AS i WHERE i.account_id = m.account_id AND i.tbl = m.tbl AND i.pk = m.pk)"""
# A versioned table's mark names the item, its rows are "{item}#{version}"; '$' is the character after '#'.
MARKED_ITEMS = f"""SELECT tbl, pk FROM sync_marks AS m WHERE account_id = ? AND tbl IN ({_VERSIONED}) AND EXISTS (
    SELECT 1 FROM items AS i WHERE i.account_id = m.account_id AND i.tbl = m.tbl AND i.pk >= m.pk || '#' AND i.pk < m.pk || '$')"""
MARKED_JOBS = "\nUNION ".join(f"""SELECT '{jobs.RECORDS}', job_id FROM coding_jobs AS j WHERE account_id = ?1 AND EXISTS (
    SELECT 1 FROM sync_marks AS m WHERE m.account_id = j.account_id AND m.tbl = '{table}'
    AND m.pk >= j.job_id AND m.pk < j.job_id || '$')""" for table in JOB_TABLES)


def count(storage, account: str) -> Optional[int]:
    """How many things of the account the cloud doesn't have as they are here; None when this Mac can't tell."""
    conn = storage.db.conn()
    tables = {row[0] for row in conn.execute("SELECT DISTINCT tbl FROM sync_marks WHERE account_id = ?", (account,))}
    if tables - set(TABLE_KEYS) - set(JOB_TABLES):
        return None
    found: set[tuple[str, str]] = set()
    for query in (MARKED_ROWS, MARKED_ITEMS, MARKED_JOBS, DRAFTS):
        found |= {(row[0], row[1]) for row in conn.execute(query, (account,))}
    found |= {(memory_ops.TABLE, str(op.get("target"))) for op in memory_ops.pending(storage, account)}
    found |= {(usage.TABLE, day) for day in usage.waiting(storage, account)}
    moving = storage.files_due()
    found |= {("blobs", key) for key in BlobMarks(storage.db).only_here(account) if moving or storage.blobs is None or storage.blobs.size(key) is not None}
    return len(found)


def answer(storage, account: str) -> Optional[int]:
    """The count, or None when it can't be read: nothing here may pass for "all of it is in the cloud"."""
    try:
        return count(storage, account)
    except Exception:
        logger.warning("What is only on this Mac could not be counted", exc_info=True)
        return None
