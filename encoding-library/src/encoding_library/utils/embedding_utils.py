import functools
import hashlib
import logging
import math
import sys
import threading
import time
from collections import OrderedDict
from datetime import datetime
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

# Loaded with this module, not in create_chunks: a host takes the text splitters'
# import when it starts, never in its first request.
from encoding_library.chunkers.enums import ChunkingType, RecursiveTechnique
from encoding_library.chunkers.factory import ChunkerFactory
from encoding_library.core.embed.calls import token_bound
from encoding_library.core.net.time_limit import OutOfTime, seconds_left
from encoding_library.utils.paygo import LimitReached, NoPlatformKey
from encoding_library.utils.platform_keys import REJECTED, classify_exception
from encoding_library.utils.platform_keys import report_failure as report_platform_key_failure

logger = logging.getLogger(__name__)


class EmbeddingKeyMissing(Exception):
    """A hosted embedding model was requested without an API key for its
    provider: the customer stored none and may not use platform keys, or
    (the subclasses) a PAYGO customer is at a FREE cap or no platform key
    serves them. `code` and `params` name the subclasses' server message;
    None for a plain missing key."""

    code: Optional[str] = None
    params: Dict[str, str] = {}

    def __init__(self, provider: str):
        self.provider = provider
        super().__init__(
            f"No API key available for embedding provider '{provider}' — "
            "the customer has not stored one."
        )


class EmbeddingKeyRejected(Exception):
    """The embedding vendor refused the key (a 401/403, an invalid key). The
    message names only the provider: the vendor's own words can quote the
    key, and this error ends in the lambdas' logs and the Step Functions
    execution history (UA-513)."""

    code = "EMBEDDING_KEY_REJECTED"

    def __init__(self, provider: str):
        self.provider = provider
        super().__init__(f"The embedding provider '{provider}' rejected the key")


def _embedding_failed(error: BaseException, provider: Optional[str], platform_key_id: Optional[str]) -> None:
    """A vendor embed call failed: a platform key is reported (a refused key
    becomes INVALID, a rate-limited one cools down), and a refused key is
    raised as EmbeddingKeyRejected with the vendor's text dropped; anything
    else is raised as it is."""
    if platform_key_id:
        report_platform_key_failure(platform_key_id, error, "an embedding")
    if provider and classify_exception(error) == REJECTED:
        raise EmbeddingKeyRejected(provider) from None
    raise error


class EmbeddingLimitReached(EmbeddingKeyMissing, LimitReached):
    """A PAYGO FREE customer at a FREE cap: nothing is embedded until it resets."""

    code = LimitReached.code

    def __init__(self, provider: str, cap: str, resets_at: datetime):
        LimitReached.__init__(self, cap, resets_at)
        self.provider = provider


class EmbeddingNoPlatformKey(EmbeddingKeyMissing, NoPlatformKey):
    """A PAYGO embedding no platform key of the provider, tier and model serves."""

    code = NoPlatformKey.code

    def __init__(self, provider: str):
        NoPlatformKey.__init__(self, provider)
        self.provider = provider


def _with_retries(ask: Callable[[Optional[float]], Any], vendor: str, **retrying: Any) -> Any:
    """ask(time) again until it answers. Within a core.net.time_limit each try
    gets the seconds that are left and none begins without any; outside one,
    ask(None)."""
    from encoding_library.utils.retry import retry_call

    if math.isinf(seconds_left()):
        return retry_call(ask, None, **retrying)

    def one_try() -> Any:
        left = seconds_left()
        # A vendor's client takes 0 for "no limit" or refuses it.
        if left <= 0:
            raise OutOfTime(vendor, cut=False)
        return ask(left)

    return retry_call(one_try, time_left=seconds_left, **retrying)


class VoyageContextualizedEmbeddings:
    """
    Encoder for Voyage contextualized chunk embedding models (voyage-context-*),
    exposing the same embed_documents/embed_query interface as the Langchain
    encoders so it is a drop-in for create_embeddings and retrieval.

    embed_documents treats the given texts as the chunks of ONE document and
    embeds them in a single API call, so each chunk's vector captures the whole
    document's context. Callers must not mix chunks of different documents in
    one call. Limits per call: 32K tokens / document, 1000 inputs, 120K tokens.
    """

    ENDPOINT = "https://api.voyageai.com/v1/contextualizedembeddings"

    def __init__(self, model: str, api_key: str):
        if not api_key:
            raise EmbeddingKeyMissing("voyage")
        self.model = model
        self.api_key = api_key

    def _call_with_usage(
        self, inputs: List[List[str]], input_type: str
    ) -> Tuple[List[List[List[float]]], Optional[int]]:
        import requests
        from encoding_library.utils.retry import is_transient_http_error
        api_key = self.api_key
        def _post(seconds):
            # raise_for_status inside the retried call so 429/5xx retry too,
            # not just connection errors.
            r = requests.post(
                self.ENDPOINT,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={"model": self.model, "inputs": inputs, "input_type": input_type},
                timeout=300 if seconds is None else seconds,
            )
            r.raise_for_status()
            return r

        response = _with_retries(_post, "voyage", operation="voyage", retry_if=is_transient_http_error)
        body = response.json()
        docs = sorted(body["data"], key=lambda d: d["index"])
        vectors = [
            [c["embedding"] for c in sorted(doc["data"], key=lambda c: c["index"])]
            for doc in docs
        ]
        # Not verified against a live response at the time this was written —
        # the voyageai SDK's own ContextualizedEmbeddingsObject reads this same
        # field off the equivalent SDK-wrapped call (response.usage.total_tokens),
        # so it should mirror here since this hits the identical REST endpoint;
        # degrades to None (no usage recorded) rather than raising if absent.
        total_tokens = (body.get("usage") or {}).get("total_tokens")
        return vectors, total_tokens

    def _call(self, inputs: List[List[str]], input_type: str) -> List[List[List[float]]]:
        vectors, _ = self._call_with_usage(inputs, input_type)
        return vectors

    def embed_documents(self, texts: List[str]) -> List[List[float]]:
        if not texts:
            return []
        return self._call([texts], input_type="document")[0]

    def embed_query(self, text: str) -> List[float]:
        return self._call([[text]], input_type="query")[0][0]


# Hosted embedding clients are cached per (model, credential hashes). Cache keys
# hold sha256 hashes, never plaintext; a rotated key is a new entry, and two
# customers share a client only when their stored credentials are
# byte-identical — the same isolation the api_key contract guarantees. What
# differs from call to call, such as its time, is no part of the key: it is
# given with the call.
_CLIENT_CACHE_MAX = 32
_client_cache: "OrderedDict[tuple, Any]" = OrderedDict()
_client_cache_lock = threading.Lock()
# id(client) -> (client, platform key id) for the cached clients built on a
# platform key, kept in step with _client_cache (an evicted client leaves it
# too), so create_embeddings can attribute a call's usage to the key. The
# stored client is compared by identity, so a reused id never matches.
_platform_key_of_client: Dict[int, Tuple[Any, str]] = {}


def _sha256(value: Optional[str]) -> str:
    return hashlib.sha256((value or "").encode("utf-8")).hexdigest()


def _cached_client(cache_key: tuple, build, platform_key_id: Optional[str] = None) -> Any:
    with _client_cache_lock:
        client = _client_cache.get(cache_key)
        if client is not None:
            _client_cache.move_to_end(cache_key)
            return client
    # A concurrent duplicate loses the race below and is discarded.
    client = build()
    with _client_cache_lock:
        existing = _client_cache.get(cache_key)
        if existing is not None:
            return existing
        _client_cache[cache_key] = client
        if platform_key_id:
            _platform_key_of_client[id(client)] = (client, platform_key_id)
        while len(_client_cache) > _CLIENT_CACHE_MAX:
            _, evicted = _client_cache.popitem(last=False)
            _platform_key_of_client.pop(id(evicted), None)
    return client


def platform_key_of(encoder: Any) -> Optional[str]:
    """The platform key id an encoder from get_embedding_model_for_customer
    embeds on, or None for a customer's own key or a local model."""
    with _client_cache_lock:
        entry = _platform_key_of_client.get(id(encoder))
    return entry[1] if entry is not None and entry[0] is encoder else None


# Voyage's tokenizers, each about 31 MB, one per model for every client of the
# process. voyageai's own loader (BaseClient.tokenizer) is a class-level
# lru_cache over (client, model) and keeps one for each client for the process
# lifetime (see documents/Incidents/RetrievalServerMemoryLeakIncidentOct2026.md):
# no client may reach it.
_TOKENIZERS_MAX = 4
_TOKENIZER_RETRY_SECONDS = 60.0
_tokenizers: "OrderedDict[str, Any]" = OrderedDict()
_no_tokenizer_until: Dict[str, float] = {}
_tokenizers_lock = threading.Lock()


class _ByteBound:
    """Counts a text as no fewer tokens than any tokenizer does: batches made
    with it may be smaller than they could be, never too large."""

    def encode_batch(self, texts: List[str]) -> List[range]:
        return [range(token_bound(text)) for text in texts]


def _load_voyage_tokenizer(model: str, hf_token: Optional[str]) -> Any:
    """From the Hugging Face Hub, or None. hf_token (the customer's own,
    optional) authenticates the download; it is passed per call and never
    exported into the process environment: this process serves many customers."""
    for token in dict.fromkeys((hf_token or None, None)):
        try:
            from tokenizers import Tokenizer
            try:
                tokenizer = Tokenizer.from_pretrained(f"voyageai/{model}", **({"token": token} if token else {}))
            except TypeError:
                # tokenizers < 0.20 spells the kwarg auth_token.
                tokenizer = Tokenizer.from_pretrained(f"voyageai/{model}", auth_token=token)
            tokenizer.no_truncation()
            return tokenizer
        except Exception as e:
            logger.warning("Voyage tokenizer of %s not loaded (%s)", model, type(e).__name__)
    return None


def _voyage_tokenizer(model: str, hf_token: Optional[str]) -> Any:
    """The model's tokenizer. Within a core.net.time_limit nothing is
    downloaded and nobody is waited for: without one here, bytes are counted."""
    found = _tokenizers.get(model)
    if found is not None:
        return found
    if not math.isinf(seconds_left()):
        return _ByteBound()
    with _tokenizers_lock:
        found = _tokenizers.get(model)
        if found is None and time.monotonic() >= _no_tokenizer_until.get(model, 0.0):
            found = _load_voyage_tokenizer(model, hf_token)
            if found is None:
                _no_tokenizer_until[model] = time.monotonic() + _TOKENIZER_RETRY_SECONDS
            else:
                _tokenizers[model] = found
                while len(_tokenizers) > _TOKENIZERS_MAX:
                    _tokenizers.popitem(last=False)
    return found if found is not None else _ByteBound()


def get_embedding_model(
    model_type_str: Optional[str] = None,
    model_name_str: Optional[str] = None,
    api_key: Optional[str] = None,
    hf_token: Optional[str] = None,
    platform_key_id: Optional[str] = None,
) -> Any:
    """
    Returns the appropriate Langchain embedding model, cached per
    (model, credential hashes) for hosted providers. Defaults to
    sentence-transformer / all-MiniLM-L6-v2 if not specified.

    Hosted providers (voyage/openai) embed on the given api_key — the
    customer's own or a platform key (then `platform_key_id` names it and
    platform_key_of reads it back off the client), never an environment
    variable; raises EmbeddingKeyMissing without one. hf_token (optional,
    the customer's own) authenticates Voyage tokenizer downloads from the HF
    Hub. Local sentence-transformer models ignore all three and are not
    cached here — consumers cache those per model, they are keyless so
    cross-customer reuse is safe.

    A client is the same whatever time a call has: create_embeddings gives
    each request what core.net.time_limit leaves it. The Langchain encoders'
    own embed_query and embed_documents know no such limit.
    """
    from encoding_library.utils.model_registry import resolve_model, is_contextualized_model
    model_type, model_name = resolve_model(model_type_str, model_name_str)

    if model_type == "sentence-transformer":
        from langchain_huggingface import HuggingFaceEmbeddings
        return HuggingFaceEmbeddings(model_name=model_name)
    if model_type not in ("openai", "voyage"):
        raise ValueError(f"Unknown language model type specified: {model_type}")
    if not api_key:
        raise EmbeddingKeyMissing(model_type)

    cache_key = (model_type, model_name, _sha256(api_key), _sha256(hf_token), platform_key_id)

    if model_type == "openai":
        from langchain_openai import OpenAIEmbeddings
        return _cached_client(cache_key, lambda: OpenAIEmbeddings(model=model_name, api_key=api_key), platform_key_id)
    if is_contextualized_model(model_name):
        return _cached_client(
            cache_key, lambda: VoyageContextualizedEmbeddings(model=model_name, api_key=api_key), platform_key_id
        )
    from langchain_voyageai import VoyageAIEmbeddings

    def _build_voyage() -> Any:
        client = VoyageAIEmbeddings(model=model_name, api_key=api_key)
        for own in (client._client, client._aclient):
            own.tokenizer = lambda model: _voyage_tokenizer(model, hf_token)
        return client

    return _cached_client(cache_key, _build_voyage, platform_key_id)


def get_embedding_model_for_customer(
    customer_id: str,
    model_type_str: Optional[str] = None,
    model_name_str: Optional[str] = None,
) -> Any:
    """
    get_embedding_model with credentials resolved per call
    (vendor_keys.resolve_embedding_key): the customer's own key, or for a
    PAYGO customer without one an EMBEDDING platform key of their tier for
    exactly this model; plus the customer's optional Hugging Face token for
    standard Voyage models (the only path that downloads a tokenizer).
    Per-call resolution keeps rotation immediate — a changed key simply
    misses the client cache. Raises EmbeddingKeyMissing when a hosted model
    is requested and no key serves it: EmbeddingLimitReached for a PAYGO
    FREE customer at a FREE cap, EmbeddingNoPlatformKey when no platform key
    fits.
    """
    from encoding_library.utils.model_registry import is_contextualized_model, resolve_model
    from encoding_library.utils.vendor_keys import get_customer_hf_token, resolve_embedding_key

    model_type, model_name = resolve_model(model_type_str, model_name_str)
    key = resolve_embedding_key(customer_id, model_type, model_name)
    hf_token = None
    if model_type == "voyage" and not is_contextualized_model(model_name):
        hf_token = get_customer_hf_token(customer_id)
    return get_embedding_model(
        model_type, model_name,
        api_key=key.api_key if key else None,
        hf_token=hf_token,
        platform_key_id=key.platform_key_id if key else None,
    )

def create_chunks(
    text_to_encode: str,
    encoder: Any,
    chunking_type: Optional[str] = None,
    chunking_technique: Optional[str] = None,
    chunk_size: Optional[int] = None,
    chunk_overlap: Optional[int] = None,
) -> List[str]:
    """
    Creates chunks for the given text using the specified chunking strategy.
    chunk_size/chunk_overlap (tokens) apply to recursive chunking only;
    semantic chunking derives boundaries from the embeddings instead.
    """
    resolved_type = chunking_type or ChunkingType.RECURSIVE.value
    size_kwargs = {}
    if resolved_type == ChunkingType.RECURSIVE.value:
        if chunk_size is not None:
            size_kwargs["chunk_size"] = int(chunk_size)
        if chunk_overlap is not None:
            size_kwargs["chunk_overlap"] = int(chunk_overlap)

    if resolved_type == ChunkingType.SEMANTIC.value and encoder is not None:
        encoder = _guarded_encoder(encoder)
    chunker = ChunkerFactory.get_chunker(
        chunking_type=resolved_type,
        technique=chunking_technique or RecursiveTechnique.TOKEN.value,
        encoder=encoder,
        **size_kwargs
    )

    return chunker.chunk(text_to_encode)

def _provider_of(encoder: Any) -> Optional[str]:
    """"voyage" or "openai" for a hosted encoder, None for a local model."""
    if isinstance(encoder, VoyageContextualizedEmbeddings):
        return "voyage"
    try:
        from langchain_voyageai import VoyageAIEmbeddings
        if isinstance(encoder, VoyageAIEmbeddings):
            return "voyage"
    except ImportError:
        pass
    openai_class = _openai_encoder_class()
    if openai_class is not None and isinstance(encoder, openai_class):
        return "openai"
    return None


def _guarded_encoder(encoder: Any) -> Any:
    """[encoder] as semantic chunking calls it (LangChain's SemanticChunker
    embeds the sentences itself): each call with the vendor retry rule, a
    refused platform key reported and a refused key raised as
    EmbeddingKeyRejected, as create_embeddings does (UA-513). A local model
    is returned as it is."""
    provider = _provider_of(encoder)
    if provider is None:
        return encoder
    from langchain_core.embeddings import Embeddings
    from encoding_library.utils.retry import is_retriable_vendor_error, retry_call

    platform_key_id = platform_key_of(encoder)

    def call(fn: Callable, arg: Any) -> Any:
        try:
            return retry_call(fn, arg, operation="embedding", retry_if=is_retriable_vendor_error)
        except Exception as e:
            _embedding_failed(e, provider, platform_key_id)

    class _Guarded(Embeddings):
        def embed_documents(self, texts: List[str]) -> List[List[float]]:
            return call(encoder.embed_documents, texts)

        def embed_query(self, text: str) -> List[float]:
            return call(encoder.embed_query, text)

    return _Guarded()


def _voyage_client(encoder: Any, seconds: Optional[float]) -> Any:
    """The encoder's client, or one like it whose request may take `seconds`."""
    if seconds is None:
        return encoder._client
    import voyageai
    return voyageai.Client(api_key=encoder._client.api_key, timeout=seconds, base_url=encoder.base_url)


def _openai_within(encoder: Any, seconds: Optional[float]) -> Any:
    """The encoder, or one over the same connections whose requests may each
    take `seconds`. The SDK's own retries would each take them anew."""
    if seconds is None:
        return encoder
    limited = encoder.client._client.with_options(timeout=seconds, max_retries=0)
    return encoder.model_copy(update={"client": limited.embeddings})


def _voyage_batches(encoder: Any, texts: List[str]) -> Iterator[List[str]]:
    """The wrapper's own _build_batches(). Texts that are one batch by their
    bytes are not counted: a question needs no tokenizer."""
    from langchain_voyageai.embeddings import VOYAGE_TOTAL_TOKEN_LIMITS

    most = VOYAGE_TOTAL_TOKEN_LIMITS.get(encoder.model, 120_000)
    if len(texts) <= (encoder.batch_size or 1000) and sum(map(token_bound, texts)) <= most:
        yield texts
        return
    for batch, _ in encoder._build_batches(texts):
        yield batch


def _embed_voyage_with_usage(encoder: Any, chunks: List[str]) -> Tuple[List[List[float]], Optional[int], int]:
    """
    Embeds via the raw voyageai client instead of the langchain_voyageai
    wrapper's embed_documents(), which discards the vendor's token-usage
    field (voyageai.object.embeddings.EmbeddingsObject.total_tokens / the
    contextualized equivalent both carry it; the wrapper only keeps
    .embeddings). Reuses the wrapper's own _build_batches() so request-size
    batching behavior is identical to going through embed_documents() —
    this is NOT a from-scratch reimplementation of its batching, just a
    swap of which call extracts the result from each batch. Returns the
    vectors, the tokens and the number of API calls made.
    """
    from encoding_library.utils.retry import is_retriable_vendor_error

    vectors: List[List[float]] = []
    total_tokens = 0
    saw_tokens = False
    calls = 0
    is_context_model = encoder._is_context_model()
    for batch in _voyage_batches(encoder, chunks):
        if is_context_model:
            kwargs: dict = dict(
                inputs=[batch],
                model=encoder.model,
                input_type="document",
                output_dimension=encoder.output_dimension,
                chunk_size=32_000,
                enable_auto_chunking=True,
            )
            response = _with_retries(
                lambda seconds: _voyage_client(encoder, seconds).contextualized_embed(**kwargs), "voyage",
                operation="embedding", retry_if=is_retriable_vendor_error,
            )
            vectors.extend(emb for result in response.results for emb in result.embeddings)
        else:
            response = _with_retries(
                lambda seconds: _voyage_client(encoder, seconds).embed(
                    batch,
                    model=encoder.model,
                    input_type="document",
                    truncation=encoder.truncation,
                    output_dimension=encoder.output_dimension,
                ),
                "voyage",
                operation="embedding",
                retry_if=is_retriable_vendor_error,
            )
            vectors.extend(response.embeddings)
        calls += 1
        batch_tokens = getattr(response, "total_tokens", None)
        if batch_tokens is not None:
            total_tokens += batch_tokens
            saw_tokens = True
    return vectors, (total_tokens if saw_tokens else None), calls


# OpenAIEmbeddings sends at most this many tokens per request
# (langchain_openai.embeddings.base.MAX_TOKENS_PER_REQUEST), read from the
# module when it has it.
_OPENAI_MAX_TOKENS_PER_REQUEST = 300_000


def _openai_encoder_class() -> Any:
    """langchain_openai's OpenAIEmbeddings when that package is loaded, else
    None: an encoder can only be one once it is, so a Voyage-only process
    never pays the import."""
    module = sys.modules.get("langchain_openai")
    return getattr(module, "OpenAIEmbeddings", None) if module is not None else None


def _openai_embedding_usage(encoder: Any, texts: List[str]) -> Tuple[Optional[int], int]:
    """
    The tokens and requests of OpenAIEmbeddings.embed_documents(texts).
    OpenAI bills an embedding by its input tokens (the response's
    usage.prompt_tokens), which langchain_openai's wrapper drops, so they
    are counted here with tiktoken, the tokenizer the wrapper itself sends:
    the model's encoding (cl100k_base when tiktoken doesn't know the model),
    newlines as spaces for the *001 models, each text cut into pieces of at
    most embedding_ctx_length tokens. Requests follow the wrapper's
    batching: at most chunk_size pieces and _OPENAI_MAX_TOKENS_PER_REQUEST
    tokens per request, plus one for the empty-input vector a text with no
    tokens gets. With check_embedding_ctx_length off the wrapper sends the
    texts as they are, chunk_size per request. The encoding is the one the
    wrapper loaded a moment before, so counting reads no file. Returns
    (None, requests) when tiktoken can't count.
    """
    chunk_size = max(int(getattr(encoder, "chunk_size", None) or 1000), 1)
    try:
        import tiktoken
        model_name = getattr(encoder, "tiktoken_model_name", None) or encoder.model
        try:
            encoding = tiktoken.encoding_for_model(model_name)
        except KeyError:
            encoding = tiktoken.get_encoding("cl100k_base")
        special = {
            name: value for name, value in (
                ("allowed_special", getattr(encoder, "allowed_special", None)),
                ("disallowed_special", getattr(encoder, "disallowed_special", None)),
            ) if value is not None
        }
        newlines_as_spaces = str(encoder.model).endswith("001")
        counts = []
        for text in texts:
            if newlines_as_spaces:
                text = text.replace("\n", " ")
            counts.append(len(encoding.encode(text, **special) if special else encoding.encode_ordinary(text)))
    except Exception as e:
        logger.warning("OpenAI embedding tokens not counted (%s)", type(e).__name__)
        return None, max(math.ceil(len(texts) / chunk_size), 1)

    if not getattr(encoder, "check_embedding_ctx_length", True):
        return sum(counts), max(math.ceil(len(texts) / chunk_size), 1)

    ctx = max(int(getattr(encoder, "embedding_ctx_length", None) or 8191), 1)
    pieces = [min(ctx, n - start) for n in counts for start in range(0, n, ctx)]
    max_tokens = getattr(
        sys.modules.get("langchain_openai.embeddings.base"), "MAX_TOKENS_PER_REQUEST", _OPENAI_MAX_TOKENS_PER_REQUEST
    )
    requests = 0
    i = 0
    while i < len(pieces):
        batch_tokens = 0
        end = i
        for j in range(i, min(i + chunk_size, len(pieces))):
            if batch_tokens + pieces[j] > max_tokens:
                if end == i:
                    end = j + 1
                break
            batch_tokens += pieces[j]
            end = j + 1
        requests += 1
        i = end
    if any(n == 0 for n in counts) and not getattr(encoder, "skip_empty", False):
        requests += 1
    return sum(counts), max(requests, 1)


def _record_embedding_usage_safe(
    customer_id: Optional[str], vendor: Optional[str], model: Optional[str], total_tokens: Optional[int],
    calls: int = 1, platform_key_id: Optional[str] = None,
    count_usage: Optional[Callable[[], Tuple[Optional[int], int]]] = None,
) -> None:
    """Prices one create_embeddings call from the catalog and records it
    (usage_tracking.record_embedding_usage): at once in a Lambda, off the
    caller's thread in a server, so an embedding on the chat path (a search,
    a memory recall) waits on no catalog read or usage write. count_usage,
    when given, counts the (tokens, requests) there instead of the caller.
    Best-effort."""
    if not customer_id or not vendor or not model:
        return
    from encoding_library.utils import usage_tracking

    def record() -> None:
        try:
            from encoding_library.utils.embedding_pricing import get_embedding_cost_per_mtok
            tokens, requests = count_usage() if count_usage is not None else (total_tokens, calls)
            cost_per_mtok = get_embedding_cost_per_mtok(vendor, model)
            cost_usd = (
                (tokens / 1_000_000) * cost_per_mtok
                if tokens is not None and cost_per_mtok is not None
                else None
            )
            usage_tracking.record_embedding_usage(
                customer_id, vendor, model, tokens, cost_usd,
                request_count=requests, platform_key_id=platform_key_id,
            )
        except Exception:
            logger.warning("Failed to record embedding usage (customer=%s)", customer_id, exc_info=True)

    usage_tracking.submit_usage_write(record)


def create_embeddings(
    chunks: List[str], encoder: Any, customer_id: Optional[str] = None
) -> List[Dict[str, Any]]:
    """
    Creates embeddings for the provided chunks using the specified encoder.
    Returns a list of chunks (dicts with vector, text, index).

    customer_id, when given, enables Cost and Usage tracking for hosted
    encoders, both vendors alike (customer rollup, FREE cap counters, and a
    platform key's usage when the encoder was built on one, platform_key_of).
    Voyage: the vendor's real token usage, captured by bypassing the
    langchain wrapper's embed_documents() (which discards it) in favor of
    calling the same underlying client directly. OpenAI: langchain_openai's
    wrapper does its own token-aware length-safe batching, so it embeds as
    it is and its tokens and requests are counted with tiktoken the way it
    splits them (_openai_embedding_usage). Local sentence-transformer models
    have no cost and are never instrumented.

    Within a core.net.time_limit a hosted model's requests have what is left
    of it, with all their tries.
    """
    if not chunks:
        return []

    from encoding_library.utils.retry import is_retriable_vendor_error, retry_call

    vendor: Optional[str] = None
    model: Optional[str] = None
    total_tokens: Optional[int] = None
    calls = 1
    count_usage: Optional[Callable[[], Tuple[Optional[int], int]]] = None

    is_voyage_langchain = False
    try:
        from langchain_voyageai import VoyageAIEmbeddings
        is_voyage_langchain = isinstance(encoder, VoyageAIEmbeddings)
    except ImportError:
        pass
    openai_class = _openai_encoder_class()

    platform_key_id = platform_key_of(encoder)
    try:
        if is_voyage_langchain:
            vendor, model = "VOYAGE", encoder.model
            embeddings, total_tokens, calls = _embed_voyage_with_usage(encoder, chunks)
        elif isinstance(encoder, VoyageContextualizedEmbeddings):
            vendor, model = "VOYAGE", encoder.model
            embeddings, total_tokens = encoder._call_with_usage([chunks], input_type="document")
            embeddings = embeddings[0]
        elif openai_class is not None and isinstance(encoder, openai_class):
            vendor, model = "OPENAI", encoder.model
            embeddings = _with_retries(
                lambda seconds: _openai_within(encoder, seconds).embed_documents(chunks), "openai",
                operation="embedding", retry_if=is_retriable_vendor_error,
            )
            count_usage = functools.partial(_openai_embedding_usage, encoder, list(chunks))
        else:
            # Local sentence-transformer path: no vendor, no cost.
            embeddings = retry_call(encoder.embed_documents, chunks, operation="embedding")
    except Exception as e:
        _embedding_failed(e, vendor.lower() if vendor else None, platform_key_id)

    _record_embedding_usage_safe(customer_id, vendor, model, total_tokens, calls, platform_key_id, count_usage)

    # Format result
    result = []
    for i, (chunk_text, embedding) in enumerate(zip(chunks, embeddings)):
        vector = embedding
        if hasattr(vector, 'tolist'):
            vector = vector.tolist()
        else:
            vector = list(vector)
            
        result.append({
            'text': chunk_text,
            'vector': vector,
            'index': i
        })
        
    return result

def cosine_similarity(vec1: List[float], vec2: List[float]) -> float:
    """
    Computes the cosine similarity between two vectors.
    """
    dot_product = sum(a * b for a, b in zip(vec1, vec2))
    norm_a = math.sqrt(sum(a * a for a in vec1))
    norm_b = math.sqrt(sum(b * b for b in vec2))
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return dot_product / (norm_a * norm_b)
