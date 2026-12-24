"""Sync: the account's change feed between a Mac and the cloud (phase 4)."""
from typing import Optional, Protocol


class SyncPort(Protocol):
    async def push(self, changes: list[dict]) -> dict:
        """Rows changed here since the last push: {"table", "key", "row" | "deleted", "updatedAt"}."""

    async def pull(self, cursor: Optional[str]) -> tuple[list[dict], Optional[str]]:
        """Changes from elsewhere after `cursor`, and the next cursor."""
