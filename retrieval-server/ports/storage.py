"""Storage: the account's rows. Every row belongs to one partition, the
`account_id` (the customer id, or `local` for This Mac).

Read side: what the engine reads while it runs a turn. Write side: generic
items by table and key, for the turn persistence moving out of the proxy
(I-9 rule 11) and the item layer (phase 3). Tables are the proxy's names
(Conversation, Message, ...); a key is the table's own key fields.
"""
from typing import Iterable, Optional, Protocol

# Each table's own key field below the partition (customerId in DynamoDB,
# account_id on the Mac). A table that isn't listed is refused by both hosts.
TABLE_KEYS = {
    "Conversation": "conversationId",
    "Message": "messageId",
    "CustomerMemory": "memoryId",
    "CustomerAIUsage": "usageDate",
    "CustomerGraphs": "graphId",
    "Instructions": "instructionKey",
    "CustomerTools": "toolId",
    "CustomerHelpers": "helperId",
    "CustomerNotes": "noteKey",
    "VendorKeys": "keyName",
    "MacProfile": "profileId",
}


class StoragePort(Protocol):
    # --- read side the engine uses today -----------------------------------
    def default_graph(self, account_id: str) -> Optional[tuple[dict, list[dict]]]:
        """The account's default agent as (graph record, step rows), or None."""

    def graph_by_id(self, graph_id: str) -> Optional[tuple[dict, list[dict]]]:
        """An agent by id as (graph record, step rows), or None."""

    def instruction_text(self, instruction_id: str, version: Optional[int]) -> Optional[str]:
        """An instruction's text, pinned to `version` or the latest."""

    def memories(self, account_id: str) -> list[dict]:
        """The account's memory items (text, kind, placements, updatedAt)."""

    def record_memory_usage(self, account_id: str, memory_context: dict, used: list[tuple[str, str]]) -> None:
        """Count that `used` memories (memoryId, how) went into this reply, once per reply."""

    def tool_records(self, account_id: str) -> list[dict]:
        """The account's connector records (CustomerTools rows)."""

    def helper_rows(self, account_id: str, helper_ids: list[str]) -> dict[str, dict]:
        """Helper rows by id (the account's and System's)."""

    def conversation_lineage(self, account_id: str, conversation_id: str) -> list[str]:
        """The conversation and the ones it was forked from, nearest first."""

    def visible_results(self, account_id: str, results: list[dict]) -> list[dict]:
        """Search results whose source still exists and isn't deleted."""

    # --- generic items (turn persistence, item layer) ----------------------
    def get_item(self, account_id: str, table: str, key: dict) -> Optional[dict]: ...

    def put_item(self, account_id: str, table: str, item: dict) -> None: ...

    def update_item(self, account_id: str, table: str, key: dict, changes: dict) -> Optional[dict]: ...

    def delete_item(self, account_id: str, table: str, key: dict) -> None: ...

    def query(self, account_id: str, table: str, *, prefix: Optional[str] = None,
              limit: Optional[int] = None, newest_first: bool = False) -> list[dict]:
        """The partition's rows of `table`, by sort key (optionally starting with `prefix`)."""

    def batch_get(self, account_id: str, table: str, keys: Iterable[dict]) -> list[dict]: ...

    def conversation_messages(self, account_id: str, conversation_id: str) -> list[dict]:
        """Every Message row of one of the account's conversations (a turn's
        thread and sequence): the cloud keys Message by conversation, the Mac
        by message, so this read has its own call."""


# --- items (engine/items, UA-611..613): the item layer's tables -------------
TABLE_KEYS.update({
    "CodingPreferences": "scope",
    "CustomerProjects": "projectId",
    "ItemTombstones": "tombstoneKey",
})


# --- items: versions, instructions, parts (engine/items/versions.py, instructions.py, parts.py, UA-612) ---
TABLE_KEYS.update({
    "EntityVersions": "versionKey",
    "Parts": "partKey",
    "PartFollowers": "followerKey",
    "InstructionUsage": "instructionId",
    "InstructionUsageSeen": "convInstKey",
})


# --- items: connectors, Mac-run servers, key names (engine/items, UA-613) ---
TABLE_KEYS.update({
    "CustomerLocalMcpServers": "serverId",
    "CustomerToolCredentials": "toolType",
})


# --- items: agents, helpers, reference data (engine/items/agents.py, helpers.py, engine/reference, UA-612) ---
TABLE_KEYS.update({
    "CustomerAgentUsage": "graphId",
    "AgentTestRuns": "runKey",
    "ReferenceData": "name",
})
