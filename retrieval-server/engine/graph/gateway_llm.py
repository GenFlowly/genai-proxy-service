"""Chat models whose calls go through a host's gateway (ports/gateway.py).

On the Mac the engine holds no key and makes no network call of its own:
each SDK gets an HTTP client whose transport is the host socket and a base URL
of /vendor/<vendor>/<the vendor's own path>. The key the SDK sends is the
GATEWAY marker, which the gateway replaces. Vendors outside the gateway's list
(LiteLLM's long tail) are refused on such a host.
"""
from functools import cached_property

# The gateway's vendor name for each provider id the factory knows.
GATEWAY_VENDOR = {"gemini": "google"}

# Vendors served through their OpenAI-compatible API, with that API's path
# below the vendor's host.
OPENAI_COMPATIBLE_PATHS = {
    "openai": "/v1",
    "xai": "/v1",
    "mistral": "/v1",
    "groq": "/openai/v1",
    "deepseek": "/v1",
    "cohere": "/compatibility/v1",
    "perplexity": "",
    "together_ai": "/v1",
    "fireworks_ai": "/inference/v1",
    "nvidia_nim": "/v1",
}


class VendorNotOnGateway(ValueError):
    pass


def vendor_of(provider: str) -> str:
    return GATEWAY_VENDOR.get(provider, provider)


def openai_compatible_kwargs(gateway, provider: str) -> dict:
    vendor = vendor_of(provider)
    return {
        "base_url": gateway.base_url(vendor) + OPENAI_COMPATIBLE_PATHS[provider],
        "http_client": gateway.http_client(vendor),
        "http_async_client": gateway.async_http_client(vendor),
    }


_anthropic_class = None
_google_class = None


def anthropic_class(gateway):
    global _anthropic_class
    if _anthropic_class is None:
        import anthropic
        from langchain_anthropic import ChatAnthropic

        class GatewayChatAnthropic(ChatAnthropic):
            @cached_property
            def _client(self) -> anthropic.Client:
                return anthropic.Client(**{**self._client_params, "http_client": _gateway().http_client(
                    "anthropic", module=_anthropic_httpx())})

            @cached_property
            def _async_client(self) -> anthropic.AsyncClient:
                return anthropic.AsyncClient(**{**self._client_params, "http_client": _gateway().async_http_client(
                    "anthropic", module=_anthropic_httpx())})

        _anthropic_class = GatewayChatAnthropic
    return _anthropic_class


def _anthropic_httpx():
    """The httpx package the installed Anthropic SDK takes clients of: httpx2
    from SDK 2.x, plain httpx (None) before."""
    from anthropic import _base_client

    return getattr(_base_client, "httpx2", None)


def google_class(gateway):
    global _google_class
    if _google_class is None:
        from google.genai import Client
        from google.genai.types import HttpOptions
        from langchain_google_genai import ChatGoogleGenerativeAI

        class GatewayChatGoogle(ChatGoogleGenerativeAI):
            def __init__(self, **kwargs):
                super().__init__(**kwargs)
                host = _gateway()
                sync_client = host.http_client("google")
                async_client = host.async_http_client("google")
                options = HttpOptions(base_url=host.base_url("google"), api_version=self.api_version,
                                      httpx_client=sync_client, httpx_async_client=async_client)
                object.__setattr__(self, "client", Client(api_key=self.google_api_key.get_secret_value(),
                                                          http_options=options))

        _google_class = GatewayChatGoogle
    return _google_class


def _gateway():
    import ports

    gateway = ports.installed("gateway")
    if gateway is None:
        raise RuntimeError("no gateway is installed")
    return gateway


def require_gateway_vendor(provider: str) -> None:
    from ports.gateway import is_vendor

    if provider not in OPENAI_COMPATIBLE_PATHS and provider not in ("anthropic", "gemini") \
            or not is_vendor(vendor_of(provider)):
        raise VendorNotOnGateway(f"provider {provider!r} is not served by the gateway")
