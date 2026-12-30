"""Search: the host's own index of the account's text, for the engine's
knowledge search, memory recall and the search_memories tool.

Installed on the Mac (hosts/mac/search.py: SQLite FTS5 and vectors, granite);
absent in the cloud, where those paths keep the customer's Zilliz.

An empty answer says that nothing matches. Both calls raise when nothing was
found and a part of what there is could not be searched.
"""
from typing import Iterable, Optional, Protocol


class SearchPort(Protocol):
    def knowledge(self, account_id: str, query: str, *, top_n: int, min_score: float,
                  exclude_message_ids: Iterable[str] = (), conversation_keys: Optional[list[str]] = None) -> list[dict]:
        """Past-conversation hits as search_knowledge returns them:
        {"id", "distance", "entity": {"note_value", "conversation_key",
        "message_key"}, "source_collection", "conversation_title"?}, best first."""

    def memories(self, account_id: str, query: str, *, top_k: int, min_score: float,
                 among: Optional[set[str]] = None) -> Optional[list[tuple[str, float]]]:
        """(memoryId, cosine) at or above min_score, best first, at most top_k;
        None when the host can't embed the query yet."""
