"""An account's data that was removed while no engine could start (UA-833).

The app names such accounts in `<dataDir>/removals.json` (desktop-app/src/engine/removals.ts), only while no
engine runs. The next one deletes their rows before it takes a call, recovers a run or syncs, and then the
file: a file that stayed would delete what the account has here later, so the engine doesn't start with it."""
import json
import logging
import os
import re

logger = logging.getLogger(__name__)

FILE = "removals.json"
_ACCOUNT = re.compile(r"[A-Za-z0-9_-]{1,128}")


def path_in(data_dir: str) -> str:
    return os.path.join(data_dir, FILE)


def run(store, data_dir: str) -> int:
    """How many accounts went. Their files are left to `store.finish_files`."""
    path = path_in(data_dir)
    try:
        with open(path, encoding="utf-8") as f:
            named = json.load(f)
    except FileNotFoundError:
        return 0
    except ValueError:
        logger.warning("The accounts to remove can't be read")
        return 0
    accounts = [a for a in named if isinstance(a, str) and _ACCOUNT.fullmatch(a) and a != "local"] if isinstance(named, list) else []
    for account in accounts:
        store.remove_partition(account, delete_workflows=lambda ids: _delete_workflows(store.db, ids), files=False)
    os.remove(path)
    logger.info("Removed what was left of %s account(s)", len(accounts))
    return len(accounts)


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
