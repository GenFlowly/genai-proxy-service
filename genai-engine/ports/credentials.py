"""Credentials: the vendor and connector keys a step needs.

Cloud: resolved inside the step from DynamoDB + KMS (graph/credentials.py,
graph/tool_credentials.py). Mac: none. The sidecar never sees a key (I-9
rule 3); the gateway injects it, so the Mac implementation answers with
`GATEWAY` markers that the LLM factory and tool clients route through the
gateway port.
"""
from typing import Iterable, Optional, Protocol

from graph_tools.providers.keys import StoredKey

GATEWAY = "gateway"


class CredentialsPort(Protocol):
    def llm(self, account_id: str, provider: str, platform_key_id: Optional[str] = None) -> dict:
        """llm_credentials for one provider, shaped like graph.credentials.credentials_for."""

    def api_key(self, account_id: str, provider: str) -> Optional[str]:
        """A provider's key for a direct call (validation, model lists), or GATEWAY."""

    def tools(self, account_id: str, refs: Iterable[str]) -> dict[str, StoredKey]:
        """Connector keys by credential ref, like resolve_tool_credentials."""

    def has_key(self, account_id: str, provider: str) -> bool: ...
