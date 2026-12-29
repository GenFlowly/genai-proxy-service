"""The account's vendor embedding model (Voyage, OpenAI) in the cloud, until its
indexes are encoding_library's. The Mac's are (hosts/mac/rag.py).

`index_params` is what a Zilliz collection's description says of its vectors:
the model, its `model_revision` and the chunker's parameters. Another model is
a re-embed (ports.cloud.reembed).

An account's model is named `<provider>/<model>` (`voyage/voyage-4-large`):
the proxy resolves it from the account's embedding key and saved choice, and
`for_account` builds the embedder for it.
"""
from typing import Optional

from graph import chunker


class ModelUnavailable(RuntimeError):
    pass


def _normalized(rows):
    import numpy as np

    rows = np.asarray(rows, dtype=np.float32)
    norms = np.linalg.norm(rows, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return rows / norms


_VENDOR_ROUTES = {"voyage": ("voyage", "/v1/embeddings"), "openai": ("openai", "/v1/embeddings")}
_VENDOR_HOSTS = {"voyage": "https://api.voyageai.com", "openai": "https://api.openai.com"}


class VendorEmbedder:
    """The account's embedding model at its vendor: through the host's gateway
    (the Mac, no key here), or straight to the vendor with `api_key` (the cloud)."""

    def __init__(self, provider: str, model: str, gateway=None, batch: int = 64, api_key: Optional[str] = None):
        if provider not in _VENDOR_ROUTES:
            raise ValueError(f"no embedding route for {provider!r}")
        self.provider = provider
        self.model = model
        self._gateway = gateway
        self._batch = batch
        self._api_key = api_key
        self.model_revision = None
        self.loaded = True

    @property
    def model_id(self) -> str:
        return f"{self.provider}/{self.model}"

    def _gw(self):
        if self._gateway is not None:
            return self._gateway
        import ports

        gateway = ports.installed("gateway")
        if gateway is None:
            raise ModelUnavailable("vendor embeddings run through a gateway")
        return gateway

    def _post(self, texts: list[str], input_type: str) -> list[list[float]]:
        vendor, path = _VENDOR_ROUTES[self.provider]
        body = {"input": texts, "model": self.model}
        if self.provider == "voyage":
            body["input_type"] = input_type
        gateway = self._gw()
        base = gateway.base_url(vendor) or _VENDOR_HOSTS[self.provider]
        headers = {"Authorization": f"Bearer {self._api_key}"} if self._api_key else {}
        with gateway.http_client(vendor, timeout=60.0) as client:
            response = client.post(base + path, json=body, headers=headers)
            response.raise_for_status()
            data = sorted(response.json()["data"], key=lambda d: d.get("index", 0))
        return _normalized([d["embedding"] for d in data]).tolist()

    def embed(self, texts: list[str]) -> list[list[float]]:
        out = []
        for start in range(0, len(texts), self._batch):
            out += self._post(texts[start:start + self._batch], "document")
        return out

    def embed_query(self, text: str) -> list[float]:
        return self._post([text], "query")[0]


def index_params(embedder) -> dict:
    return {"model": embedder.model_id, "model_revision": embedder.model_revision, **chunker.PARAMS}


def split_model_id(model_id: Optional[str]) -> Optional[tuple[str, str]]:
    """(provider, model) of an account model id, or None for anything that isn't one."""
    if not isinstance(model_id, str) or "/" not in model_id:
        return None
    provider, model = model_id.split("/", 1)
    if provider not in _VENDOR_ROUTES or not model.strip():
        return None
    return provider, model.strip()


def for_account(model_id: str, *, gateway=None, api_key: Optional[str] = None) -> "VendorEmbedder":
    """The account's vendor embedder: through the Mac's gateway, or on the account's key in the cloud."""
    parts = split_model_id(model_id)
    if parts is None:
        raise ValueError(f"{model_id!r} is not an account embedding model")
    return VendorEmbedder(parts[0], parts[1], gateway=gateway, api_key=api_key)


def embed_item(embedder, item_id: str, text: str, kind: str = "turn") -> list[dict]:
    """An item chunked by the one chunker and embedded: rows for a VectorPort."""
    chunks = chunker.chunk_item(item_id, text, kind)
    vectors = embedder.embed([c["text"] for c in chunks]) if chunks else []
    return [{**c, "vector": v} for c, v in zip(chunks, vectors)]
