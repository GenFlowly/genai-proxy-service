"""Customer entitlements: which features the customer's stored credentials
make possible. The proxy server sends them with each request, and tools that
need a setting the customer lacks are dropped before the model sees them, the
same bind-time gate memory consent uses.

None means the caller sent no entitlements (voice, an older proxy). Nothing is
dropped then, and each tool discovers a missing setting itself.
"""
from typing import Iterable, Optional

import ports

# Embed the query and search the customer's vector DB.
VECTOR_SEARCH_TOOLS = frozenset({"search_knowledge_base", "search_memories"})
WEB_SEARCH_TOOLS = frozenset({"web_search"})


def can_search_vectors(entitlements: Optional[dict]) -> bool:
    """Whether the customer's vectors can be searched."""
    if entitlements is None:
        return True
    return bool(entitlements.get("is_vector_db_storing_enabled")) and bool(
        entitlements.get("is_embedding_creation_enabled")
    )


def can_search(entitlements: Optional[dict], use: str) -> bool:
    """Whether the customer's items can be searched for a use of
    ports.cloud.rag: the unified index finds them by their words without a
    key or a vector DB."""
    if can_search_vectors(entitlements):
        return True
    if ports.installed("search") is not None:
        return False
    from ports.cloud import rag

    return rag.answers(use)


def can_search_web(entitlements: Optional[dict]) -> bool:
    if entitlements is None:
        return True
    return bool(entitlements.get("is_web_search_enabled"))


def entitled_tools(names: Iterable[str], entitlements: Optional[dict]) -> list[str]:
    """names, in order, without the tools the customer can't use."""
    blocked: set[str] = set()
    if not can_search(entitlements, "tool"):
        blocked |= VECTOR_SEARCH_TOOLS
    if not can_search_web(entitlements):
        blocked |= WEB_SEARCH_TOOLS
    return [name for name in names if name not in blocked]
