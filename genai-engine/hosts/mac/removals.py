"""An account's data that was removed while no engine could start (UA-833).

The app names such accounts in `<dataDir>/removals.json` (desktop-app/src/engine/removals.ts), only while no
engine runs: `[{"account", "at"}]`, `at` the removal's time in ms. The next engine deletes their rows before it
takes a call, recovers a run or syncs, and takes them off the note; with rows that can't go it doesn't start.
What the account has got here since `at` was never removed: then nothing of it goes, and the removal stays
open, as one that can't be read does (`is_open`), until the account is removed again."""
import json
import logging
import os
import re
from typing import NamedTuple, Optional

logger = logging.getLogger(__name__)

FILE = "removals.json"
_ACCOUNT = re.compile(r"[A-Za-z0-9_-]{1,128}")
_open = False
# The accounts the app has a line for, as it last said (`POST /engine/sync/account`); None before.
_listed: Optional[frozenset[str]] = None


class RemovalFailed(RuntimeError):
    """A noted account's rows couldn't go."""


class Noted(NamedTuple):
    account: str
    at: int


def path_in(data_dir: str) -> str:
    return os.path.join(data_dir, FILE)


def is_open() -> bool:
    """Whether a removal the app noted wasn't made: some account's data is still here."""
    return _open


def list_accounts(accounts: list[str]) -> None:
    global _listed
    _listed = frozenset(accounts)


def run(store, data_dir: str) -> list[str]:
    """The accounts that went. Their files are left to `store.finish_files`."""
    global _open, _listed
    _open, _listed = False, None
    try:
        entries = _read(data_dir)
    except (OSError, ValueError) as e:
        logger.warning("The accounts to remove can't be read: %s", type(e).__name__)
        _open = True
        return []
    if entries is None:
        return []
    gone, left = [], []
    try:
        for entry in entries:
            noted = _noted(entry)
            if noted is None or _written_since(store.db.conn(), noted):
                left.append(entry)
                continue
            store.remove_partition(noted.account, delete_workflows=lambda ids: _delete_workflows(store.db, ids), files=False)
            gone.append(noted.account)
        _write(data_dir, left)
    except Exception as e:
        raise RemovalFailed(f"an account's data can't be removed ({type(e).__name__})") from e
    _open = bool(left)
    logger.info("Removed what was left of %s account(s); %s still to be removed", len(gone), len(left))
    return gone


def settle(store, data_dir: str, account: str) -> None:
    """After the account was removed while the engine runs: a removal of it is no longer open. What can't be read
    stays open while an account has rows here that the app doesn't list: it may be the one that was to go."""
    global _open
    if not _open:
        return
    try:
        try:
            entries = _read(data_dir) or []
        except ValueError:
            if _unlisted(store.db.conn()):
                return
            entries = []
        named = [(entry, _noted(entry)) for entry in entries]
        unclear = any(noted is None for _, noted in named) and _unlisted(store.db.conn())
        left = [entry for entry, noted in named if (unclear if noted is None else noted.account != account)]
        _write(data_dir, left)
        _open = bool(left)
    except OSError as e:
        logger.warning("The accounts to remove can't be written: %s", type(e).__name__)


def _read(data_dir: str) -> Optional[list]:
    try:
        with open(path_in(data_dir), encoding="utf-8") as f:
            entries = json.load(f)
    except FileNotFoundError:
        return None
    if not isinstance(entries, list):
        raise ValueError("not a list")
    return entries


def _write(data_dir: str, entries: list) -> None:
    path = path_in(data_dir)
    if not entries:
        if os.path.lexists(path):
            os.remove(path)
        return
    fd = os.open(f"{path}.new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(entries, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f"{path}.new", path)


def _noted(entry) -> Optional[Noted]:
    if not isinstance(entry, dict):
        return None
    account, at = entry.get("account"), entry.get("at")
    if not isinstance(account, str) or not _ACCOUNT.fullmatch(account) or account == "local":
        return None
    return Noted(account, at) if type(at) is int and at > 0 else None


_WITH_ROWS = ("SELECT account_id FROM items UNION SELECT account_id FROM runs UNION SELECT account_id FROM coding_jobs"
              " UNION SELECT account_id FROM sync_gaps")


def _unlisted(conn) -> bool:
    """Whether an account has rows here that the app doesn't list, or hasn't said yet which it does."""
    from hosts.mac.sync.engine import UNSYNCED_PARTITIONS

    return _listed is None or any(r[0] not in _listed and r[0] not in UNSYNCED_PARTITIONS for r in conn.execute(_WITH_ROWS))


# When each was last written, by SQLite's own clock. Not sync_marks: a mark's number can be ahead of the time.
_LAST_WRITTEN = (
    "SELECT MAX(updated_at) FROM items WHERE account_id = ?",
    "SELECT MAX(created_at) FROM runs WHERE account_id = ?",
    "SELECT MAX(created_at) FROM run_events WHERE account_id = ?",
    "SELECT MAX(updated_at) FROM coding_jobs WHERE account_id = ?",
)


def _written_since(conn, noted: Noted) -> bool:
    return any((conn.execute(statement, (noted.account,)).fetchone()[0] or 0) > noted.at for statement in _LAST_WRITTEN)


# DBOS's own order: these name a workflow without a foreign key; the other tables' rows go with workflow_status's.
_WORKFLOW_ROWS = {
    "workflow_input": "DELETE FROM workflow_input WHERE workflow_uuid = ?",
    "workflow_output": "DELETE FROM workflow_output WHERE workflow_uuid = ?",
    "operation_outputs": "DELETE FROM operation_outputs WHERE workflow_uuid = ?",
    "workflow_status": "DELETE FROM workflow_status WHERE workflow_uuid = ?",
}


def _delete_workflows(db, ids: list[str]) -> None:
    """DBOS deletes only once it is launched, and that recovers the runs. A file of an earlier DBOS may lack a table."""

    def delete(conn):
        there = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        for table, statement in _WORKFLOW_ROWS.items():
            if table in there:
                conn.executemany(statement, [(i,) for i in ids])

    db.write(delete)
