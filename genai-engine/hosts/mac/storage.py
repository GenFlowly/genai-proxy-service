"""Storage on the SQLite file: the account's rows as JSON items.

An item is (account_id, tbl, pk, body): tbl is the proxy's table name, pk the
value of that table's key field (ports.storage.TABLE_KEYS). The item layer
(phase 3) fills the tables; the engine reads what it needs while a turn runs.
"""
import json
import logging
import uuid
from typing import Iterable, Optional

from hosts.mac import legacy_index
from ports.storage import TABLE_KEYS

logger = logging.getLogger(__name__)

SYSTEM_ACCOUNT = "System"
_MEMORY_PREFIX = "MEM#"
_USAGE_PREFIX = "MEMUSE#"
_database = None


def open_database(path: str):
    global _database
    from hosts.mac.db import Database

    _database = Database(path)
    return _database


def database():
    if _database is None:
        raise RuntimeError("the engine database is not open")
    return _database


def _key_of(table: str, key_or_item: dict) -> str:
    if table not in TABLE_KEYS:
        raise ValueError(f"table {table!r} is not served by the storage port")
    value = key_or_item.get(TABLE_KEYS[table])
    if not isinstance(value, str) or not value:
        raise ValueError(f"{table} needs {TABLE_KEYS[table]}")
    return value


class SqliteStorage:
    def __init__(self, db, blobs=None):
        self.db = db
        self.blobs = blobs
        self._listeners: list = []
        self._partition_listeners: list = []

    def add_listener(self, listener) -> None:
        """listener(account_id, table, pk) after every item written or deleted
        through the port. It must be cheap and must not raise."""
        self._listeners.append(listener)

    def add_partition_listener(self, listener) -> None:
        """listener(partition) after a partition's rows were removed or became another's. What it
        raises fails the call: the caller's next try, or the next start (db.INDEX_DUE), goes on with it."""
        self._partition_listeners.append(listener)

    def _changed(self, account_id: str, table: str, pk: str) -> None:
        for listener in self._listeners:
            try:
                listener(account_id, table, pk)
            except Exception:
                logger.warning("A storage listener failed", exc_info=True)

    # --- generic items -------------------------------------------------------
    def get_item(self, account_id, table, key):
        row = self.db.conn().execute("SELECT body FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                                     (account_id, table, _key_of(table, key))).fetchone()
        return json.loads(row[0]) if row else None

    def put_item(self, account_id, table, item):
        body = {**item, "customerId": account_id}
        pk = _key_of(table, item)
        self.db.conn().execute(
            "INSERT INTO items (account_id, tbl, pk, body) VALUES (?, ?, ?, ?) ON CONFLICT (account_id, tbl, pk)"
            " DO UPDATE SET body = excluded.body, updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)",
            (account_id, table, pk, json.dumps(body, default=str)))
        self._changed(account_id, table, pk)

    def update_item(self, account_id, table, key, changes):
        pk = _key_of(table, key)

        def update(conn):
            row = conn.execute("SELECT body FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                               (account_id, table, pk)).fetchone()
            if row is None:
                return None
            body = {**json.loads(row[0]), **changes}
            conn.execute("UPDATE items SET body = ?, updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
                         " WHERE account_id = ? AND tbl = ? AND pk = ?",
                         (json.dumps(body, default=str), account_id, table, pk))
            return body

        body = self.db.write(update)
        if body is not None:
            self._changed(account_id, table, pk)
        return body

    def delete_item(self, account_id, table, key):
        pk = _key_of(table, key)
        self.db.conn().execute("DELETE FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                               (account_id, table, pk))
        self._changed(account_id, table, pk)

    def query(self, account_id, table, *, prefix: Optional[str] = None, limit: Optional[int] = None,
              newest_first: bool = False):
        if table not in TABLE_KEYS:
            raise ValueError(f"table {table!r} is not served by the storage port")
        sql = "SELECT body FROM items WHERE account_id = ? AND tbl = ?"
        params: list = [account_id, table]
        if prefix:
            sql += " AND substr(pk, 1, ?) = ?"
            params += [len(prefix), prefix]
        sql += " ORDER BY pk " + ("DESC" if newest_first else "ASC")
        if limit is not None:
            sql += " LIMIT ?"
            params.append(int(limit))
        return [json.loads(r[0]) for r in self.db.conn().execute(sql, params).fetchall()]

    def batch_get(self, account_id, table, keys: Iterable[dict]):
        return [item for key in keys if (item := self.get_item(account_id, table, key)) is not None]

    def conversation_messages(self, account_id, conversation_id):
        rows = self.db.conn().execute(
            "SELECT body FROM items WHERE account_id = ? AND tbl = 'Message'"
            " AND json_extract(body, '$.conversationId') = ?", (account_id, conversation_id)).fetchall()
        return [json.loads(r[0]) for r in rows]

    # --- read side -----------------------------------------------------------
    def _graph(self, account_id: str, graph_id: str):
        item = self.get_item(account_id, "CustomerGraphs", {"graphId": graph_id})
        if item is None:
            return None
        nodes = item.get("nodes") or []
        record = {k: v for k, v in item.items() if k != "nodes"}
        return record, nodes

    def default_graph(self, account_id):
        from graph import node_types

        for owner in (account_id, SYSTEM_ACCOUNT):
            for item in self.query(owner, "CustomerGraphs"):
                if not item.get("isDefault"):
                    continue
                nodes = item.get("nodes") or []
                if owner == account_id and any(node_types.NODE_KINDS.get(n.get("nodeType")) == node_types.CODING
                                               for n in nodes):
                    break
                return {k: v for k, v in item.items() if k != "nodes"}, nodes
        return None

    def graph_by_id(self, graph_id):
        """The agent in the context's partition, else a System one: never another account's."""
        from ports import partition

        for owner in (partition.current(), SYSTEM_ACCOUNT):
            if owner and (found := self._graph(owner, graph_id)) is not None:
                return found
        from hosts.mac import agents

        return agents.from_host(graph_id)

    def instruction_text(self, instruction_id, version):
        rows = self.db.conn().execute(
            "SELECT body FROM items WHERE tbl = 'Instructions' AND json_extract(body, '$.instructionId') = ?",
            (instruction_id,)).fetchall()
        bodies = [json.loads(r[0]) for r in rows]
        if version is not None:
            bodies = [b for b in bodies if int(b.get("version") or 0) == int(version)]
        if not bodies:
            return None
        newest = max(bodies, key=lambda b: int(b.get("version") or 0))
        text = newest.get("instructions")
        return text if isinstance(text, str) else None

    def memories(self, account_id):
        return self.query(account_id, "CustomerMemory", prefix=_MEMORY_PREFIX)

    def record_memory_usage(self, account_id, memory_context, used):
        if not memory_context or not used:
            return
        turn = memory_context.get("turn_started_at")
        message_id = memory_context.get("response_message_id")

        def record(conn):
            for memory_id, how in used:
                usage_id = f"{_USAGE_PREFIX}{memory_id[len(_MEMORY_PREFIX):]}#{turn}#{message_id}"
                fresh = conn.execute(
                    "INSERT INTO items (account_id, tbl, pk, body) VALUES (?, 'CustomerMemory', ?, ?)"
                    " ON CONFLICT DO NOTHING",
                    (account_id, usage_id, json.dumps({"customerId": account_id, "memoryId": usage_id,
                                                       "conversationId": memory_context.get("conversation_id"),
                                                       "messageId": message_id, "usedAt": turn, "how": how})))
                if fresh.rowcount:
                    conn.execute(
                        "UPDATE items SET body = json_set(body, '$.hitCount', COALESCE(json_extract(body,"
                        " '$.hitCount'), 0) + 1, '$.lastUsedAt', ?) WHERE account_id = ? AND tbl = 'CustomerMemory'"
                        " AND pk = ?", (turn, account_id, memory_id))

        self.db.write(record)

    def tool_records(self, account_id):
        from items import mcp_servers

        return self.query(account_id, "CustomerTools") + [mcp_servers.tool_record(row) for row in mcp_servers.rows(self, account_id)]

    def helper_rows(self, account_id, helper_ids):
        found = {}
        for helper_id in helper_ids:
            row = (self.get_item(account_id, "CustomerHelpers", {"helperId": helper_id})
                   or self.get_item(SYSTEM_ACCOUNT, "CustomerHelpers", {"helperId": helper_id}))
            if row is not None:
                found[helper_id] = row
        return found

    def conversation_lineage(self, account_id, conversation_id):
        lineage = [conversation_id]
        current = conversation_id
        while len(lineage) <= 10:
            row = self.get_item(account_id, "Conversation", {"conversationId": current}) or {}
            parent = row.get("parentConversationId")
            if not parent or parent in lineage:
                break
            lineage.append(parent)
            current = parent
        return lineage

    def visible_results(self, account_id, results):
        from graph.visibility import unique_texts

        kept = []
        for result in unique_texts(results):
            data_type = result.get("data_type")
            metadata = result.get("metadata") or {}
            key = metadata.get("conversation_key") or metadata.get("note_key") or result.get("item_id")
            if data_type == "conversation":
                row = self.get_item(account_id, "Conversation", {"conversationId": key}) if key else None
                if row is None or row.get("is_delete") or row.get("archived"):
                    continue
                if row.get("title"):
                    result = {**result, "conversation_title": row["title"]}
            elif data_type == "notes":
                row = self.get_item(account_id, "CustomerNotes", {"noteKey": key}) if key else None
                if row is None or row.get("is_delete") is True:
                    continue
            else:
                # No other type has a check here.
                continue
            kept.append(result)
        return kept

    # --- partitions (I-9 rule 20) ----------------------------------------------
    # Callers refuse both while any run is pending (api.py, 409 PARTITION_BUSY):
    # a run's input, checkpoints and finalizer name its partition.
    def attach_partition(self, from_account: str, to_account: str) -> dict:
        """This Mac's rows become the account's, in one transaction. A row the
        account already has under the same key is replaced by this Mac's. What
        This Mac deleted was never the account's, so those records don't move:
        a connector removed here would remove the account's of that name. A
        vendor key's row stays: it goes with its key, which only the app can
        move (hosts/mac/sync/keys.py set_here); the account's keys are asked for
        from the start, so one deleted on the way comes down again. The
        blobs follow once the rows are the account's: a message's attachment
        keys and the files under them take the account's prefix, so the same
        key names the same bytes here and in the cloud (hosts/mac/sync/blobs.py)."""
        from hosts.mac.sync.blobs import BlobMarks
        from hosts.mac.sync.keys import META_SINCE
        from hosts.mac.sync.state import TOMBSTONES_TABLE, SyncState

        def attach(conn):
            out = {}
            conn.execute("DELETE FROM engine_meta WHERE key = ?", (META_SINCE.format(partition=to_account),))
            for table in _account_tables(conn):
                if table == "items":
                    conn.execute("DELETE FROM items WHERE account_id = ? AND tbl = ?", (from_account, TOMBSTONES_TABLE))
                    conn.execute("DELETE FROM items WHERE account_id = ? AND (tbl, pk) IN"
                                 " (SELECT tbl, pk FROM items WHERE account_id = ? AND tbl != 'VendorKeys')",
                                 (to_account, from_account))
                    # Every row moved is pending for the account (hosts/mac/sync): marked before it changes hands.
                    out["sync_marks"] = SyncState.mark_moved(conn, from_account, to_account)
                    out["attachments"] = _rekey_attachments(conn, from_account, to_account)
                    cur = conn.execute("UPDATE items SET account_id = ?, body = json_set(body, '$.customerId', ?)"
                                       " WHERE account_id = ? AND tbl != 'VendorKeys'",
                                       (to_account, to_account, from_account))
                    # What This Mac made is the account's own now: the author fields that named the old partition follow.
                    for field in ("creator", "ownerId", "authorId", "setBy"):
                        conn.execute(f"UPDATE items SET body = json_set(body, '$.{field}', ?) WHERE account_id = ?"
                                     f" AND json_extract(body, '$.{field}') = ?", (to_account, to_account, from_account))
                elif table == "blob_sync":
                    out[table] = BlobMarks.move(conn, from_account, to_account)
                    continue
                elif table in ("sync_marks", "sync_state"):
                    # This Mac's partition is never synced: whatever it holds here is dropped, the account's kept.
                    cur = conn.execute(f"DELETE FROM {table} WHERE account_id = ?", (from_account,))
                    if table == "sync_marks":
                        continue
                elif key := legacy_index.key_of(table):
                    conn.execute(f"DELETE FROM {table} WHERE account_id = ? AND {key} IN"
                                 f" (SELECT {key} FROM {table} WHERE account_id = ?)", (to_account, from_account))
                    cur = conn.execute(f"UPDATE {table} SET account_id = ? WHERE account_id = ?",
                                       (to_account, from_account))
                else:
                    cur = conn.execute(f"UPDATE {table} SET account_id = ? WHERE account_id = ?",
                                       (to_account, from_account))
                out[table] = cur.rowcount
            self._index_due(conn, from_account)
            return out

        out = self.db.write(attach)
        if self.blobs is not None:
            out["blobs"] = self.blobs.move_prefix(f"customers/{from_account}", f"customers/{to_account}")
        self._partition_changed(from_account)
        return out

    def remove_partition(self, account_id: str, delete_workflows=None) -> dict:
        """Every row and file of one account: our tables, its runs' DBOS rows
        (through DBOS, children included), their checkpoints, and its blob folder.
        They can be read in the file until it is written anew, which is due from
        then on (hosts/mac/cleanup.py erase).
        delete_workflows(ids) defaults to DBOS.delete_workflows."""
        from hosts.mac.db import ERASE_DUE
        from hosts.mac.sync.keys import META_SINCE

        conn = self.db.conn()
        runs = [r[0] for r in conn.execute("SELECT run_id FROM runs WHERE account_id = ?", (account_id,))]
        ids = _with_children(conn, runs)
        if ids:
            (delete_workflows or _dbos_delete_workflows)(ids)

        def remove(conn):
            out = {}
            for start in range(0, len(ids), 500):
                batch = ids[start:start + 500]
                marks = ",".join("?" * len(batch))
                for table in ("checkpoints", "writes"):
                    if _has_table(conn, table):
                        cur = conn.execute(f"DELETE FROM {table} WHERE thread_id IN ({marks})", batch)
                        out[table] = out.get(table, 0) + cur.rowcount
            for table in _account_tables(conn):
                cur = conn.execute(f"DELETE FROM {table} WHERE account_id = ?", (account_id,))
                out[table] = cur.rowcount
            conn.execute("DELETE FROM engine_meta WHERE key = ?", (META_SINCE.format(partition=account_id),))
            conn.execute("INSERT OR REPLACE INTO engine_meta (key, value) VALUES (?, ?)", (ERASE_DUE, uuid.uuid4().hex))
            self._index_due(conn, account_id)
            return out

        out = self.db.write(remove)
        out["workflows"] = len(ids)
        if self.blobs is not None:
            out["blobs"] = self.blobs.remove_prefix(account_id) + self.blobs.remove_prefix(f"customers/{account_id}")
        self._partition_changed(account_id)
        return out

    def _index_due(self, conn, partition: str) -> None:
        from hosts.mac.db import INDEX_DUE

        if self._partition_listeners:
            conn.execute("INSERT OR REPLACE INTO engine_meta (key, value) VALUES (?, '1')", (INDEX_DUE + partition,))

    def _partition_changed(self, partition: str) -> None:
        for listener in self._partition_listeners:
            listener(partition)


def _with_children(conn, run_ids: list[str]) -> list[str]:
    """The runs and every workflow they started, recursively."""
    if not run_ids or not _has_table(conn, "workflow_status"):
        return list(run_ids)
    found = list(dict.fromkeys(run_ids))
    frontier = list(found)
    while frontier:
        marks = ",".join("?" * len(frontier))
        children = [r[0] for r in conn.execute(
            f"SELECT workflow_uuid FROM workflow_status WHERE parent_workflow_id IN ({marks})", frontier)]
        frontier = [c for c in children if c not in found]
        found += frontier
    return found


def _dbos_delete_workflows(ids: list[str]) -> None:
    from dbos import DBOS

    for start in range(0, len(ids), 500):
        DBOS.delete_workflows(ids[start:start + 500], delete_children=True)


def _rekey_attachments(conn, from_account: str, to_account: str) -> int:
    """The moved messages' attachment keys take the account's prefix, as their blobs are about to, and each is to go up."""
    source, target = f"customers/{from_account}/", f"customers/{to_account}/"
    rows = conn.execute("SELECT pk, body FROM items WHERE account_id = ? AND tbl = 'Message' AND instr(body, ?) > 0",
                        (from_account, source)).fetchall()
    changed = 0
    for pk, body in rows:
        message = json.loads(body)
        refs = [a for a in message.get("attachments") or [] if isinstance(a, dict)]
        if not any(isinstance(a.get("s3Key"), str) and a["s3Key"].startswith(source) for a in refs):
            continue
        for ref in refs:
            if isinstance(ref.get("s3Key"), str) and ref["s3Key"].startswith(source):
                ref["s3Key"] = target + ref["s3Key"][len(source):]
                conn.execute("INSERT OR IGNORE INTO blob_sync (account_id, key) VALUES (?, ?)", (to_account, ref["s3Key"]))
        conn.execute("UPDATE items SET body = ? WHERE account_id = ? AND tbl = 'Message' AND pk = ?",
                     (json.dumps(message, separators=(",", ":")), from_account, pk))
        changed += 1
    return changed


def _has_table(conn, name: str) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone() is not None


def _account_tables(conn) -> list[str]:
    """Every table of ours with an account_id column."""
    from hosts.mac.db import ACCOUNT_TABLES

    return [*ACCOUNT_TABLES, *legacy_index.account_tables(conn)]
