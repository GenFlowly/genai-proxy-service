"""Gateway: how vendor calls leave the engine.

Cloud: nothing installed, every SDK talks HTTPS to its vendor. Mac: every call
goes to Electron's host socket at /vendor/<vendor>/<vendor-relative path>; the
gateway adds the key and forwards. Vendors: openai, anthropic, google, xai,
mistral, groq, deepseek, cohere, perplexity, together_ai, fireworks_ai,
nvidia_nim, voyage, tavily, and `connector:<connectorId>`.
"""
from typing import Optional, Protocol

VENDORS = frozenset({
    "openai", "anthropic", "google", "xai", "mistral", "groq", "deepseek", "cohere", "perplexity",
    "together_ai", "fireworks_ai", "nvidia_nim", "voyage", "tavily",
})


def is_vendor(name: str) -> bool:
    return name in VENDORS or (name.startswith("connector:") and len(name) > len("connector:"))


class GatewayPort(Protocol):
    def base_url(self, vendor: str) -> str:
        """The URL an SDK uses as its base (http://engine-gateway/vendor/<vendor>)."""

    def http_client(self, vendor: str, *, timeout: Optional[float] = None, module=None):
        """An httpx.Client whose transport reaches the gateway; `module` names
        another httpx-shaped package (httpx2, which the Anthropic SDK requires)."""

    def async_http_client(self, vendor: str, *, timeout: Optional[float] = None, module=None):
        """An httpx.AsyncClient whose transport reaches the gateway."""

    def websocket_url(self, vendor: str, path: str) -> str: ...
