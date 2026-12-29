"""Hosted embedding clients must be reused per (model, credential hashes),
while a changed credential must always produce a fresh client, never another
customer's. The ~31MB tokenizer of a Voyage model is one for all of them: the
SDK's own loader keeps one per client in a class-level lru_cache (see
documents/Incidents/RetrievalServerMemoryLeakIncidentOct2026.md)."""
import pytest

import tokenizers

from encoding_library.core.embed.calls import token_bound
from encoding_library.utils import embedding_utils, vendor_keys
from encoding_library.utils.embedding_utils import (
    EmbeddingKeyMissing,
    VoyageContextualizedEmbeddings,
    get_embedding_model,
    get_embedding_model_for_customer,
)

VOYAGE_MODEL = "voyage-3.5"
CONTEXT_MODEL = "voyage-context-3"
OPENAI_MODEL = "text-embedding-3-small"


class FakeTokenizer:
    def no_truncation(self):
        pass

    def encode_batch(self, texts):
        return [[0] for _ in texts]


@pytest.fixture(autouse=True)
def clear_client_cache():
    caches = (embedding_utils._client_cache, embedding_utils._tokenizers, embedding_utils._no_tokenizer_until)
    for cache in caches:
        cache.clear()
    yield
    for cache in caches:
        cache.clear()


def count_tokens(client, *texts):
    """What the SDK and the langchain wrapper do to size a batch."""
    return [len(tokens) for tokens in client._client.tokenize(list(texts), model=client.model)]


@pytest.fixture
def fake_tokenizer_loads(monkeypatch):
    calls = []

    def fake_from_pretrained(identifier, **kwargs):
        calls.append((identifier, kwargs))
        return FakeTokenizer()

    monkeypatch.setattr(
        tokenizers.Tokenizer, "from_pretrained", staticmethod(fake_from_pretrained)
    )
    return calls


def test_same_credentials_return_same_voyage_instance(fake_tokenizer_loads):
    first = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1")
    second = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1")
    assert first is second


def test_every_client_of_a_model_counts_with_one_tokenizer(fake_tokenizer_loads):
    clients = [get_embedding_model("voyage", VOYAGE_MODEL, api_key=f"pa-key-{i}") for i in range(3)]
    assert fake_tokenizer_loads == []
    assert [count_tokens(client, "a", "b") for client in clients] == [[1, 1]] * 3
    assert len(fake_tokenizer_loads) == 1
    count_tokens(get_embedding_model("voyage", "voyage-4", api_key="pa-key-1"), "a")
    assert [identifier for identifier, _ in fake_tokenizer_loads] == [f"voyageai/{VOYAGE_MODEL}", "voyageai/voyage-4"]


def test_no_more_than_a_few_tokenizers_are_kept(fake_tokenizer_loads):
    for i in range(embedding_utils._TOKENIZERS_MAX + 2):
        count_tokens(get_embedding_model("voyage", f"voyage-{i}", api_key="pa-key-1"), "a")
    assert len(embedding_utils._tokenizers) == embedding_utils._TOKENIZERS_MAX


def test_same_credentials_return_same_openai_instance():
    first = get_embedding_model("openai", OPENAI_MODEL, api_key="sk-key-1")
    second = get_embedding_model("openai", OPENAI_MODEL, api_key="sk-key-1")
    assert first is second


def test_rotated_key_builds_new_instance(fake_tokenizer_loads):
    first = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1")
    second = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-2")
    assert first is not second


def test_different_customers_keys_never_share_a_client(fake_tokenizer_loads):
    a = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-customer-a")
    b = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-customer-b")
    assert a is not b
    assert a.voyage_api_key.get_secret_value() == "pa-customer-a"
    assert b.voyage_api_key.get_secret_value() == "pa-customer-b"


def test_hf_token_change_builds_new_instance(fake_tokenizer_loads):
    without = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1")
    with_token = get_embedding_model(
        "voyage", VOYAGE_MODEL, api_key="pa-key-1", hf_token="hf-tok"
    )
    assert without is not with_token


def test_lru_bound_holds(fake_tokenizer_loads):
    for i in range(embedding_utils._CLIENT_CACHE_MAX + 8):
        get_embedding_model("voyage", VOYAGE_MODEL, api_key=f"pa-key-{i}")
    assert len(embedding_utils._client_cache) == embedding_utils._CLIENT_CACHE_MAX


def test_evicted_entry_is_rebuilt(fake_tokenizer_loads):
    first = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-0")
    for i in range(1, embedding_utils._CLIENT_CACHE_MAX + 1):
        get_embedding_model("voyage", VOYAGE_MODEL, api_key=f"pa-key-{i}")
    rebuilt = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-0")
    assert rebuilt is not first


def test_the_sdks_own_loader_is_never_reached(fake_tokenizer_loads):
    client = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1")
    assert isinstance(client._client.tokenizer(VOYAGE_MODEL), FakeTokenizer)
    assert isinstance(client._aclient.tokenizer(VOYAGE_MODEL), FakeTokenizer)
    assert type(client._client).tokenizer.cache_info().currsize == 0


def test_hf_token_passed_to_hub_download(fake_tokenizer_loads):
    count_tokens(get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1", hf_token="hf-secret"), "a")
    identifier, kwargs = fake_tokenizer_loads[0]
    assert identifier == f"voyageai/{VOYAGE_MODEL}"
    assert kwargs.get("token") == "hf-secret"


def test_anonymous_download_omits_token_kwarg(fake_tokenizer_loads):
    count_tokens(get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1"), "a")
    _, kwargs = fake_tokenizer_loads[0]
    assert "token" not in kwargs


def test_without_the_tokenizer_a_text_counts_as_its_bytes_and_the_hub_is_left_alone_for_a_while(monkeypatch):
    asked = []

    def boom(identifier, **kwargs):
        asked.append(kwargs)
        raise RuntimeError("hub down")

    monkeypatch.setattr(tokenizers.Tokenizer, "from_pretrained", staticmethod(boom))
    client = get_embedding_model("voyage", VOYAGE_MODEL, api_key="pa-key-1", hf_token="hf-secret")
    assert count_tokens(client, "ab", "\u00e9") == [token_bound("ab"), token_bound("\u00e9")]
    # A refused token is no reason to go without: these files are public.
    assert asked == [{"token": "hf-secret"}, {}]
    count_tokens(client, "ab")
    assert len(asked) == 2
    embedding_utils._no_tokenizer_until[VOYAGE_MODEL] = 0.0
    monkeypatch.setattr(tokenizers.Tokenizer, "from_pretrained", staticmethod(lambda identifier, **kwargs: FakeTokenizer()))
    assert count_tokens(client, "ab") == [1]


def test_contextualized_model_cached_without_tokenizer(fake_tokenizer_loads):
    first = get_embedding_model("voyage", CONTEXT_MODEL, api_key="pa-key-1")
    second = get_embedding_model("voyage", CONTEXT_MODEL, api_key="pa-key-1")
    assert isinstance(first, VoyageContextualizedEmbeddings)
    assert first is second
    assert fake_tokenizer_loads == []


def test_missing_key_still_raises():
    with pytest.raises(EmbeddingKeyMissing):
        get_embedding_model("voyage", VOYAGE_MODEL, api_key=None)


def test_for_customer_fetches_hf_token_for_standard_voyage(monkeypatch, fake_tokenizer_loads):
    hf_calls = []
    monkeypatch.setattr(
        vendor_keys, "resolve_embedding_key", lambda cid, mt, mn=None: vendor_keys.EmbeddingKey("pa-key-1")
    )
    monkeypatch.setattr(
        vendor_keys,
        "get_customer_hf_token",
        lambda cid: hf_calls.append(cid) or "hf-tok",
    )
    count_tokens(get_embedding_model_for_customer("CU1", "voyage", VOYAGE_MODEL), "a")
    assert hf_calls == ["CU1"]
    assert fake_tokenizer_loads[0][1].get("token") == "hf-tok"


def test_for_customer_skips_hf_token_for_openai(monkeypatch):
    monkeypatch.setattr(
        vendor_keys, "resolve_embedding_key", lambda cid, mt, mn=None: vendor_keys.EmbeddingKey("sk-key-1")
    )

    def fail(cid):
        raise AssertionError("hf token fetched for a non-voyage model")

    monkeypatch.setattr(vendor_keys, "get_customer_hf_token", fail)
    get_embedding_model_for_customer("CU1", "openai", OPENAI_MODEL)
