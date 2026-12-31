"""Voyage AI embeddings over plain HTTPS: POST /v1/embeddings, and
POST /v1/contextualizedembeddings for a contextual model (ModelSpec.contextual),
which reads a document's chunks together."""
from functools import partial
from typing import Iterable, Optional, Sequence

from encoding_library.adapters._hosted import (
    DEFAULT_BACKOFF_SECONDS, DEFAULT_RETRIES, DEFAULT_TIMEOUT_SECONDS, QUERY_RECUT, Counter, EmbedCall, HostedVendor,
    document_vectors_of,
)
from encoding_library.core import metrics
from encoding_library.core.embed.calls import by_document, cut_to, document_windows, pack_windows, token_bound
from encoding_library.core.embed.protocol import INPUT_QUERY, BatchEmbedder, Limits
from encoding_library.core.net.transport import Transport
from encoding_library.core.registry import ModelSpec

NAME = "voyage"
BASE_URL = "https://api.voyageai.com"
EMBEDDINGS_PATH = "/v1/embeddings"
CONTEXTUAL_PATH = "/v1/contextualizedembeddings"

# Voyage takes up to 1,000 inputs a request; fewer keeps a response small.
MAX_INPUTS_PER_CALL = 128
# The smallest total-token limit of a request among Voyage's models (120K for
# voyage-4-large, voyage-3-large, voyage-code-3; 320K and 1M for the lighter ones).
MAX_TOKENS_PER_CALL = 120_000

# A contextual request takes 1,000 documents and 16K chunks; a chunk is a
# vector of the answer, so fewer chunks keep it within a transport's size cap.
CONTEXTUAL_MAX_CHUNKS_PER_CALL = 1000
# Voyage's limit on a document, and with auto chunking off (chunks sent as they
# were cut here) on a whole voyage-context-4 request.
CONTEXTUAL_MAX_TOKENS_PER_CALL = 32_000
WINDOWS_RECUT = "windows_recut"


def contextual_limits(spec: ModelSpec) -> Limits:
    """What one contextual call takes. VoyageVendor and VoyageBatch cut a
    document by these and no others."""
    return Limits(CONTEXTUAL_MAX_CHUNKS_PER_CALL, min(CONTEXTUAL_MAX_TOKENS_PER_CALL, int(spec.max_tokens)))


class VoyageVendor(HostedVendor):
    """`max_inputs` and `max_tokens_per_call` size the calls of standard
    models; a contextual one has `contextual_limits`, counted by `tokens`. A
    host gives its VoyageVendor and its VoyageBatch the same counter.

    The count is an estimate. A contextual call that Voyage refuses as a bad
    request is sent again, once, with its windows cut by the byte bound; the
    windows of other calls keep their context."""

    name = NAME
    path = EMBEDDINGS_PATH
    contextual = True

    def __init__(self, transport: Transport, *, batch: Optional[BatchEmbedder] = None, retries: int = DEFAULT_RETRIES,
                 backoff: float = DEFAULT_BACKOFF_SECONDS, timeout: float = DEFAULT_TIMEOUT_SECONDS,
                 max_inputs: int = MAX_INPUTS_PER_CALL, max_tokens_per_call: Optional[int] = MAX_TOKENS_PER_CALL,
                 tokens: Optional[Counter] = None):
        super().__init__(transport, batch=batch, retries=retries, backoff=backoff, timeout=timeout,
                         max_inputs=max_inputs, max_tokens_per_call=max_tokens_per_call, tokens=tokens)

    def limits(self, spec: ModelSpec) -> Limits:
        return contextual_limits(spec) if spec.contextual else super().limits(spec)

    def _window(self, spec: ModelSpec) -> int:
        return contextual_limits(spec).max_tokens_per_call if spec.contextual else super()._window(spec)

    def _body(self, texts: Sequence[str], spec: ModelSpec, input_type: str) -> dict:
        return {"model": spec.name, "input": list(texts), "input_type": input_type}

    def _requests(self, texts: list[str], spec: ModelSpec, input_type: str,
                  groups: Optional[Sequence[int]]) -> Iterable[EmbedCall]:
        if not spec.contextual:
            return super()._requests(texts, spec, input_type, groups)
        return self._contextual_calls(by_document(texts, groups), spec, input_type, self._tokens)

    @staticmethod
    def _contextual_calls(documents: Sequence[Sequence[str]], spec: ModelSpec, input_type: str,
                          tokens: Counter) -> list[EmbedCall]:
        limits = contextual_limits(spec)
        windows = [window for document in documents for window in document_windows(document, limits, tokens=tokens)]
        return [EmbedCall(CONTEXTUAL_PATH, {"model": spec.name, "inputs": call, "input_type": input_type},
                          partial(document_vectors_of, sizes=[len(window) for window in call]))
                for call in pack_windows(windows, limits, tokens=tokens)]

    def _smaller(self, call: EmbedCall, spec: ModelSpec, input_type: str) -> list[EmbedCall]:
        if not spec.contextual:
            return super()._smaller(call, spec, input_type)
        documents, code = call.body["inputs"], WINDOWS_RECUT
        if input_type == INPUT_QUERY:
            documents, code = [[cut_to(text, self._window(spec)) for text in one] for one in documents], QUERY_RECUT
        calls = self._contextual_calls(documents, spec, input_type, token_bound)
        if [one.body for one in calls] == [call.body]:
            return []
        metrics.count(metrics.ADAPTER_ERRORS, adapter=self.name, operation="embed", code=code)
        return calls
