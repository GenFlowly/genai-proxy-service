"""Storage on the SQLite file: the account's rows as JSON items.

An item is (account_id, tbl, pk, body): tbl is the proxy's table name, pk the
value of that table's key field (ports.storage.TABLE_KEYS). The item layer
(phase 3) fills the tables; the engine reads what it needs while a turn runs.
"""
import json
import logging
from typing import Iterable, Optional

from ports.storage import TABLE_KEYS

logger = logging.getLogger(__name__)

SYSTEM_ACCOUNT = "System"
_MEMORY_PREFIX = "MEM#"
_USAGE_PREFIX = "USE#"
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
    def __init__(self, db, mcp=None):
        self.db = db
        self.mcp = mcp

    # --- generic items -------------------------------------------------------
    def get_item(self, account_id, table, key):
        row = self.db.conn().execute("SELECT body FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                                     (account_id, table, _key_of(table, key))).fetchone()
        return json.loads(row[0]) if row else None

    def put_item(self, account_id, table, item):
        body = {**item, "customerId": account_id}
        self.db.conn().execute(
            "INSERT INTO items (account_id, tbl, pk, body) VALUES (?, ?, ?, ?) ON CONFLICT (account_id, tbl, pk)"
            " DO UPDATE SET body = excluded.body, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)",
            (account_id, table, _key_of(table, item), json.dumps(body, default=str)))

    def update_item(self, account_id, table, key, changes):
        pk = _key_of(table, key)

        def update(conn):
            row = conn.execute("SELECT body FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                               (account_id, table, pk)).fetchone()
            if row is None:
                return None
            body = {**json.loads(row[0]), **changes}
            conn.execute("UPDATE items SET body = ?, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)"
                         " WHERE account_id = ? AND tbl = ? AND pk = ?",
                         (json.dumps(body, default=str), account_id, table, pk))
            return body

        return self.db.write(update)

    def delete_item(self, account_id, table, key):
        self.db.conn().execute("DELETE FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                               (account_id, table, _key_of(table, key)))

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
        row = self.db.conn().execute("SELECT account_id FROM items WHERE tbl = 'CustomerGraphs' AND pk = ?",
                                     (graph_id,)).fetchone()
        return self._graph(row[0], graph_id) if row else None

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
        return self.query(account_id, "CustomerMemories", prefix=_MEMORY_PREFIX)

    def record_memory_usage(self, account_id, memory_context, used):
        if not memory_context or not used:
            return
        turn = memory_context.get("turn_started_at")
        message_id = memory_context.get("response_message_id")

        def record(conn):
            for memory_id, how in used:
                usage_id = f"{_USAGE_PREFIX}{memory_id[len(_MEMORY_PREFIX):]}#{turn}#{message_id}"
                fresh = conn.execute(
                    "INSERT INTO items (account_id, tbl, pk, body) VALUES (?, 'CustomerMemories', ?, ?)"
                    " ON CONFLICT DO NOTHING",
                    (account_id, usage_id, json.dumps({"customerId": account_id, "memoryId": usage_id,
                                                       "conversationId": memory_context.get("conversation_id"),
                                                       "messageId": message_id, "usedAt": turn, "how": how})))
                if fresh.rowcount:
                    conn.execute(
                        "UPDATE items SET body = json_set(body, '$.hitCount', COALESCE(json_extract(body,"
                        " '$.hitCount'), 0) + 1, '$.lastUsedAt', ?) WHERE account_id = ? AND tbl = 'CustomerMemories'"
                        " AND pk = ?", (turn, account_id, memory_id))

        self.db.write(record)

    def tool_records(self, account_id):
        records = self.query(account_id, "CustomerTools")
        if self.mcp is not None:
            try:
                records += [host_mcp_record(server) for server in self.mcp.servers()]
            except Exception:
                logger.warning("The MCP host's servers could not be listed", exc_info=True)
        return records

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
            kept.append(result)
        return kept

    # --- partitions (I-9 rule 20) ----------------------------------------------
    def attach_partition(self, from_account: str, to_account: str) -> dict:
        """This Mac's rows become the account's, in one transaction."""
        def attach(conn):
            out = {}
            for table in _account_tables(conn):
                if table == "items":
                    conn.execute("DELETE FROM items WHERE account_id = ? AND (tbl, pk) IN"
                                 " (SELECT tbl, pk FROM items WHERE account_id = ?)", (to_account, from_account))
                    cur = conn.execute("UPDATE items SET account_id = ?, body = json_set(body, '$.customerId', ?)"
                                       " WHERE account_id = ?", (to_account, to_account, from_account))
                else:
                    cur = conn.execute(f"UPDATE {table} SET account_id = ? WHERE account_id = ?",
                                       (to_account, from_account))
                out[table] = cur.rowcount
            return out

        return self.db.write(attach)

    def remove_partition(self, account_id: str) -> dict:
        """Every row of one account, its runs' checkpoints and DBOS rows included."""
        def remove(conn):
            runs = [r[0] for r in conn.execute("SELECT run_id FROM runs WHERE account_id = ?", (account_id,))]
            out = {}
            for start in range(0, len(runs), 500):
                batch = runs[start:start + 500]
                marks = ",".join("?" * len(batch))
                for table, column in (("checkpoints", "thread_id"), ("writes", "thread_id"),
                                      ("operation_outputs", "workflow_uuid"), ("notifications", "destination_uuid"),
                                      ("workflow_events", "workflow_uuid"), ("workflow_status", "workflow_uuid")):
                    if _has_table(conn, table):
                        cur = conn.execute(f"DELETE FROM {table} WHERE {column} IN ({marks})", batch)
                        out[table] = out.get(table, 0) + cur.rowcount
            for table in _account_tables(conn):
                cur = conn.execute(f"DELETE FROM {table} WHERE account_id = ?", (account_id,))
                out[table] = cur.rowcount
            return out

        return self.db.write(remove)


def _has_table(conn, name: str) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone() is not None


def _account_tables(conn) -> list[str]:
    """Every table of ours with an account_id column: the fixed ones and each vector table."""
    from hosts.mac.db import ACCOUNT_TABLES

    tables = list(ACCOUNT_TABLES)
    tables += [r[0] for r in conn.execute("SELECT table_name FROM vector_collections")]
    return tables


def host_mcp_record(server: dict) -> dict:
    """A Mac-run MCP server as a tool record: its tools are `<server>_<tool>`."""
    return {
        "toolId": f"host_mcp:{server.get('id')}",
        "name": server.get("name") or server.get("id"),
        "provider": "host_mcp",
        "status": "active",
        "serverId": server.get("id"),
        "discoveredTools": server.get("tools") or [],
    }
