"""Coding preferences (CodingPreferenceService): what a coding agent may do
per chat, project or agent. CodingPreferences rows keyed by scope
`<chat|project|agent>#<id>`."""

TABLE = "CodingPreferences"


def scope_key(scope: str, item_id: str) -> str:
    return f"{scope}#{item_id}"


def forget(storage, account_id: str, scope: str, item_id: str) -> None:
    """The chat, project or agent itself was deleted: its preference goes too."""
    storage.delete_item(account_id, TABLE, {"scope": scope_key(scope, item_id)})
