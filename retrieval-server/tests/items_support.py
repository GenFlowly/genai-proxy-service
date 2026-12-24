"""The generic storage port in memory, for the item layer's tests: what both
hosts implement (ports.storage), with a graph read like the Mac's."""
import copy
from typing import Iterable, Optional

from ports.storage import TABLE_KEYS

SYSTEM = "System"


class MemoryStorage:
    def __init__(self):
        self.rows: dict[tuple, dict] = {}

    @staticmethod
    def _pk(table, key):
        if table not in TABLE_KEYS:
            raise ValueError(f"table {table!r} is not served by the storage port")
        value = key.get(TABLE_KEYS[table])
        if not isinstance(value, str) or not value:
            raise ValueError(f"{table} needs {TABLE_KEYS[table]}")
        return value

    def get_item(self, account_id, table, key):
        row = self.rows.get((account_id, table, self._pk(table, key)))
        return copy.deepcopy(row) if row is not None else None

    def put_item(self, account_id, table, item):
        self.rows[(account_id, table, self._pk(table, item))] = copy.deepcopy({**item, "customerId": account_id})

    def update_item(self, account_id, table, key, changes):
        pk = (account_id, table, self._pk(table, key))
        if pk not in self.rows:
            return None
        self.rows[pk] = {**self.rows[pk], **copy.deepcopy(changes)}
        return copy.deepcopy(self.rows[pk])

    def delete_item(self, account_id, table, key):
        self.rows.pop((account_id, table, self._pk(table, key)), None)

    def query(self, account_id, table, *, prefix: Optional[str] = None, limit: Optional[int] = None,
              newest_first: bool = False):
        found = sorted(((pk, row) for (a, t, pk), row in self.rows.items()
                        if a == account_id and t == table and (not prefix or pk.startswith(prefix))),
                       key=lambda pair: pair[0], reverse=newest_first)
        rows = [copy.deepcopy(row) for _, row in found]
        return rows[:limit] if limit is not None else rows

    def batch_get(self, account_id, table, keys: Iterable[dict]):
        return [item for key in keys if (item := self.get_item(account_id, table, key)) is not None]

    def conversation_messages(self, account_id, conversation_id):
        return [r for r in self.query(account_id, "Message") if r.get("conversationId") == conversation_id]

    def graph_by_id(self, graph_id):
        from ports import partition

        for owner in (partition.current(), SYSTEM):
            item = self.get_item(owner, "CustomerGraphs", {"graphId": graph_id}) if owner else None
            if item is not None:
                return {k: v for k, v in item.items() if k != "nodes"}, item.get("nodes") or []
        return None

    def table(self, account_id, table) -> list[dict]:
        return self.query(account_id, table)
