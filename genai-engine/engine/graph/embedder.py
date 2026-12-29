"""The engine's one embedder (I-9 rules 18, 29, 30).

* Granite: granite-embedding-small-english-r2 int8 through onnxruntime, from
  the files the Mac app downloads (<modelsDir>/<model id>/, with its
  manifest.json). The revision must be the one the app pins
  (desktop-app/resources/models/granite*/manifest.json): another is refused,
  never mixed into an index. CLS pooling through the model's
  sentence_embedding output, cut at 512 tokens, unit length. Batch 1 by
  default: the int8 model quantizes activations per batch, so a text's
  vector moves with its batch partner (cosine 0.992-0.998 measured); alone it
  is the same vector on every run and every host. EMBED_BATCH=2 trades that
  for nothing (throughput is the same at any batch).
* The account's vendor model (Voyage, OpenAI) through the host's gateway.

`index_params` is what an index stores with its vectors: the model, its
`model_revision` and the chunker's parameters (the same names on the Mac's
`vector_collections` row and in a Zilliz collection's description). A change
in any of them is a re-embed on the Mac; in the cloud, which pays for it, only
another model is (ports.cloud.reembed).

An account's model is named `<provider>/<model>` (`voyage/voyage-4-large`):
the proxy resolves it from the account's embedding key and saved choice, and
`for_account` builds the embedder for it on either host.
"""
import json
import logging
import os
import threading
from typing import Optional

from graph import chunker

logger = logging.getLogger(__name__)

GRANITE_ID = "granite-embedding-small-english-r2"
GRANITE_REVISION = "1dc7835ba0cb9c76a3618d0bf0c427c97671b3c8"
GRANITE_DIMS = 384
MAX_TOKENS = 512
MAX_BATCH = 2
DEFAULT_BATCH = 1
_PAD_TOKEN = "[PAD]"


class ModelUnavailable(RuntimeError):
    pass


def _batch_size() -> int:
    try:
        return max(1, min(MAX_BATCH, int(os.environ.get("EMBED_BATCH", DEFAULT_BATCH))))
    except ValueError:
        return DEFAULT_BATCH


def _normalized(rows):
    import numpy as np

    rows = np.asarray(rows, dtype=np.float32)
    norms = np.linalg.norm(rows, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return rows / norms


class GraniteEmbedder:
    def __init__(self, model_dir: str, variant: str = "int8"):
        self.model_dir = model_dir
        try:
            with open(os.path.join(model_dir, "manifest.json")) as f:
                manifest = json.load(f)
        except (OSError, ValueError) as e:
            raise ModelUnavailable(f"no manifest for {GRANITE_ID}") from e
        revision = (manifest.get("source") or {}).get("revision")
        if manifest.get("id") != GRANITE_ID or revision != GRANITE_REVISION:
            raise ModelUnavailable(f"{manifest.get('id')}@{revision} is not the pinned {GRANITE_ID}@{GRANITE_REVISION}")
        self.model_revision = revision
        self.dims = int(manifest.get("dims") or GRANITE_DIMS)
        self.max_tokens = min(MAX_TOKENS, int(manifest.get("maxTokens") or MAX_TOKENS))
        self.model_path = os.path.join(model_dir, *(manifest.get("variants") or {}).get(
            variant, "onnx/model_quantized.onnx").split("/"))
        self._tokenizer = None
        self._session = None
        self._lock = threading.Lock()

    @property
    def model_id(self) -> str:
        return GRANITE_ID

    @property
    def loaded(self) -> bool:
        return self._session is not None

    def load(self) -> None:
        with self._lock:
            if self._session is not None:
                return
            import onnxruntime as ort
            from tokenizers import Tokenizer

            tokenizer = Tokenizer.from_file(os.path.join(self.model_dir, "tokenizer.json"))
            pad_id = tokenizer.token_to_id(_PAD_TOKEN)
            tokenizer.enable_truncation(max_length=self.max_tokens)
            tokenizer.enable_padding(pad_id=pad_id if pad_id is not None else 0, pad_token=_PAD_TOKEN)
            options = ort.SessionOptions()
            threads = os.environ.get("EMBED_THREADS")
            if threads:
                options.intra_op_num_threads = int(threads)
            self._session = ort.InferenceSession(self.model_path, sess_options=options,
                                                 providers=["CPUExecutionProvider"])
            self._outputs = [o.name for o in self._session.get_outputs()]
            self._tokenizer = tokenizer

    def embed(self, texts: list[str]) -> list[list[float]]:
        """L2-normalized vectors, in the order of `texts`."""
        import numpy as np

        self.load()
        order = sorted(range(len(texts)), key=lambda i: len(texts[i] or " "))
        out: list = [None] * len(texts)
        size = _batch_size()
        for start in range(0, len(order), size):
            batch = order[start:start + size]
            encoded = self._tokenizer.encode_batch([texts[i] or " " for i in batch])
            ids = np.array([e.ids for e in encoded], dtype=np.int64)
            mask = np.array([e.attention_mask for e in encoded], dtype=np.int64)
            if "sentence_embedding" in self._outputs:
                (vectors,) = self._session.run(["sentence_embedding"], {"input_ids": ids, "attention_mask": mask})
            else:
                (hidden,) = self._session.run([self._outputs[0]], {"input_ids": ids, "attention_mask": mask})
                vectors = hidden[:, 0, :]
            for i, vector in zip(batch, _normalized(vectors)):
                out[i] = vector.tolist()
        return out

    def embed_query(self, text: str) -> list[float]:
        return self.embed([text])[0]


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


def granite_dir(models_dir: str) -> str:
    return os.path.join(models_dir, GRANITE_ID)


def from_models_dir(models_dir: Optional[str], *, load: bool = True) -> Optional[GraniteEmbedder]:
    """Granite from the app's models folder, loaded, or None when it isn't there."""
    if not models_dir:
        return None
    try:
        embedder = GraniteEmbedder(granite_dir(models_dir))
        if load:
            embedder.load()
        return embedder
    except ModelUnavailable as e:
        logger.info("No granite model: %s", e)
        return None
    except Exception:
        logger.exception("The granite model could not be loaded")
        return None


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
