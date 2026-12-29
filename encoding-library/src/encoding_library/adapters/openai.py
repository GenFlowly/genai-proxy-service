"""OpenAI embeddings over plain HTTPS (POST /v1/embeddings)."""
from typing import Optional, Sequence

from encoding_library.adapters._hosted import (
    DEFAULT_BACKOFF_SECONDS, DEFAULT_RETRIES, DEFAULT_TIMEOUT_SECONDS, Counter, HostedVendor,
)
from encoding_library.core.embed.protocol import BatchEmbedder
from encoding_library.core.net.transport import HttpResponse, Transport
from encoding_library.core.registry import ModelSpec

NAME = "openai"
BASE_URL = "https://api.openai.com"
EMBEDDINGS_PATH = "/v1/embeddings"

# OpenAI takes up to 2,048 inputs a request; fewer keeps a response small.
MAX_INPUTS_PER_CALL = 128
# OpenAI's limit on the tokens of one request, summed over its inputs.
MAX_TOKENS_PER_CALL = 300_000

# A 429 that is not a rate limit: the account has no credit left, and waiting does not help.
QUOTA_EXHAUSTED = "insufficient_quota"


def refusal(response: HttpResponse) -> Optional[tuple[str, bool]]:
    if response.status != 429:
        return None
    try:
        error = response.json().get("error")
    except (ValueError, AttributeError):
        return None
    if isinstance(error, dict) and QUOTA_EXHAUSTED in (error.get("code"), error.get("type")):
        return "quota_exhausted", False
    return None


class OpenAIVendor(HostedVendor):
    name = NAME
    path = EMBEDDINGS_PATH

    def __init__(self, transport: Transport, *, batch: Optional[BatchEmbedder] = None, retries: int = DEFAULT_RETRIES,
                 backoff: float = DEFAULT_BACKOFF_SECONDS, timeout: float = DEFAULT_TIMEOUT_SECONDS,
                 max_inputs: int = MAX_INPUTS_PER_CALL, max_tokens_per_call: Optional[int] = MAX_TOKENS_PER_CALL,
                 tokens: Optional[Counter] = None):
        super().__init__(transport, batch=batch, retries=retries, backoff=backoff, timeout=timeout,
                         max_inputs=max_inputs, max_tokens_per_call=max_tokens_per_call, refusal=refusal, tokens=tokens)

    def _body(self, texts: Sequence[str], spec: ModelSpec, input_type: str) -> dict:
        return {"model": spec.name, "input": list(texts), "encoding_format": "float"}
