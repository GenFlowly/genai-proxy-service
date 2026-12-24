"""Reading the Mac app's Build store (desktop-app/src/store/schema.ts) for the
one-time import (hosts/mac/build_import.py): rows of a table, JSON columns,
and writes that never overwrite what the engine already has."""
import json
import sqlite3
from typing import Optional


def _text(value) -> Optional[str]:
    return value if isinstance(value, str) and value != "" else None


def _json(value, default=None):
    if not isinstance(value, str) or not value:
        return default
    try:
        return json.loads(value)
    except ValueError:
        return default


def _has_table(src: sqlite3.Connection, name: str) -> bool:
    return src.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone() is not None


def _rows(src: sqlite3.Connection, table: str, order: str = "rowid") -> list[sqlite3.Row]:
    if not _has_table(src, table):
        return []
    return src.execute(f"SELECT * FROM {table} ORDER BY {order}").fetchall()


def put_new(storage, account_id: str, table: str, key: dict, item: dict) -> bool:
    """Writes `item` unless the partition already has a row under `key`."""
    if storage.get_item(account_id, table, key) is not None:
        return False
    storage.put_item(account_id, table, item)
    return True


def _tombstone_new(storage, account_id: str, table: str, item_id: str, deleted_at: str) -> None:
    from items import common

    if storage.get_item(account_id, common.TOMBSTONES, {"tombstoneKey": f"{table}#{item_id}"}) is None:
        common.tombstone(storage, account_id, table, item_id, deleted_at)
