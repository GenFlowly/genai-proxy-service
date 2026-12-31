"""Local embedding models through onnxruntime on the CPU.

A model is what its ModelSpec says (core.registry.spec_from_manifest): the
folder, the weights of each variant, the files with their hashes, the pooling
and the prefixes. Nothing here names a model.

A model is loaded on its first embed, once per process, and only whole: every
manifest file its variant needs is there with the listed size and sha256, or
the load is an EmbedderUnavailable whose message is one of the codes below.
The files of the manifest's other variants are not needed: an installed model
has one variant.

local_batch is 1 by default: an int8 graph quantizes its activations per
batch, so a text's vector moves with the texts beside it (cosine 0.90-0.998
measured). Alone, it is the same vector on every run.

A text is cut at max_input_tokens, document or query, however much longer the
model's own window is: attention's memory and time grow with the square of the
length (granite, on an M2 Max: 1,000 tokens 0.25 s and 0.35 GB, 8,192 tokens
40 s and 6.7 GB), and memory recall embeds a user's whole message. A host whose
model has chunks longer than the default raises it.
"""
import hashlib
import json
import logging
import os
import threading
from dataclasses import dataclass
from typing import Any, Mapping, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.embed.protocol import (
    INPUT_DOCUMENT, INPUT_QUERY, BatchEmbedder, EmbedderUnavailable, EmbeddingError, EmbedResult, Limits,
)
from encoding_library.core.registry import LOCAL_VENDOR, ModelSpec

logger = logging.getLogger(__name__)

DEFAULT_VARIANT = "int8"
DEFAULT_LOCAL_BATCH = 1
DEFAULT_MAX_INPUTS = 1024
DEFAULT_MAX_INPUT_TOKENS = 2048
EMPTY_INPUT = " "

FILES_MISSING = "model_files_missing"
FILES_MISMATCH = "model_files_mismatch"
RUNTIME_MISSING = "runtime_missing"
LOAD_FAILED = "model_load_failed"
RUN_FAILED = "model_run_failed"

POOL_CLS = "cls"
POOL_MEAN = "mean"
POOL_LAST = "last"
POOLINGS = (POOL_CLS, POOL_MEAN, POOL_LAST)

TOKENIZER_FILE = "tokenizer.json"
TOKENIZER_CONFIG_FILE = "tokenizer_config.json"
SPECIAL_TOKENS_FILE = "special_tokens_map.json"

# What the graphs call their inputs and outputs.
INPUT_IDS = "input_ids"
ATTENTION_MASK = "attention_mask"
TOKEN_TYPE_IDS = "token_type_ids"
POSITION_IDS = "position_ids"
PAST_PREFIX = "past_key_values."
POOLED_OUTPUT = "sentence_embedding"
HIDDEN_OUTPUTS = ("last_hidden_state", "token_embeddings")
_DTYPES = {"tensor(int64)": "int64", "tensor(int32)": "int32", "tensor(float)": "float32", "tensor(float16)": "float16"}


def _check_model(spec: ModelSpec) -> str:
    """The spec's pooling; EmbeddingError("unsupported_model") for a model this vendor cannot embed."""
    if spec.vendor != LOCAL_VENDOR:
        raise EmbeddingError("unsupported_model", f"{spec.id}: not a local model")
    if spec.contextual:
        raise EmbeddingError("unsupported_model", f"{spec.id}: a contextual model is not embedded here")
    pooling = spec.pooling or POOL_CLS
    if pooling not in POOLINGS:
        raise EmbeddingError("unsupported_model", f"{spec.id}: no pooling {pooling!r}")
    return pooling


def _safe(path: Any) -> str:
    """A manifest's path, which stays inside the model's folder."""
    if (not isinstance(path, str) or not path or "\\" in path
            or any(part in ("", ".", "..") for part in path.split("/"))):
        raise EmbedderUnavailable(FILES_MISMATCH)
    return path


@dataclass(frozen=True)
class _Files:
    """A model's files on disk: its folder, the variant's weights, and the
    manifest entries that variant needs (path -> (size, sha256))."""
    root: str
    weights: str
    listed: Mapping[str, tuple[int, str]]

    def at(self, path: str) -> str:
        return os.path.join(self.root, *path.split("/"))

    def signature(self) -> Optional[tuple]:
        """(path, size, mtime) of every file, None when one is missing."""
        out = []
        for path in dict.fromkeys((self.weights, TOKENIZER_FILE, *self.listed)):
            try:
                stat = os.stat(self.at(path))
            except OSError:
                return None
            out.append((path, stat.st_size, stat.st_mtime_ns))
        return tuple(out)


def _files(spec: ModelSpec, variant: str) -> _Files:
    root = spec.extra.get("model_dir")
    variants = spec.extra.get("variants") or {}
    if not root or not variants:
        raise EmbedderUnavailable(FILES_MISSING)
    # The Mac app reports a model as installed by the same rule: the preferred variant, else the manifest's first.
    weights = _safe(variants.get(variant) or next(iter(variants.values())))
    others = [_safe(path) for path in variants.values() if path != weights]
    listed = {}
    for entry in spec.extra.get("files") or ():
        try:
            path, size, digest = _safe(entry["path"]), int(entry["size"]), str(entry["sha256"]).lower()
        except (KeyError, TypeError, ValueError):
            raise EmbedderUnavailable(FILES_MISMATCH) from None
        # A variant's external data is its weights' name with a suffix (model.onnx, model.onnx_data).
        if not any(path.startswith(other) for other in others):
            listed[path] = (size, digest)
    return _Files(str(root), weights, listed)


@dataclass(frozen=True)
class _Model:
    identity: tuple
    session: Any
    tokenizer: Any
    # (name, numpy dtype, shape) of every input the graph declares.
    inputs: tuple[tuple[str, str, tuple], ...]
    outputs: tuple[str, ...]
    # None: the tokenizer names no padding token, and texts run one by one.
    pad_id: Optional[int]
    pad_left: bool


def _token(value: Any) -> Optional[str]:
    text = value.get("content") if isinstance(value, dict) else value
    return text if isinstance(text, str) and text else None


def _padding(tokenizer, config: dict, special: dict, pooling: str) -> tuple[Optional[int], bool]:
    """(padding token id, whether it goes on the left) from the tokenizer's own files."""
    own = tokenizer.padding or {}
    token = _token(config.get("pad_token")) or _token(special.get("pad_token")) or _token(own.get("pad_token"))
    side = config.get("padding_side") or own.get("direction")
    return tokenizer.token_to_id(token) if token else None, pooling == POOL_LAST or side == "left"


class OnnxVendor:
    """core.embed.protocol.Vendor for the models on this machine. `key` is
    ignored: a local model has none. So is `groups`: no local model is
    contextual, and a spec that says it is one is refused."""

    name = LOCAL_VENDOR
    batch: Optional[BatchEmbedder] = None

    def __init__(self, *, local_batch: int = DEFAULT_LOCAL_BATCH, threads: Optional[int] = None,
                 variant: str = DEFAULT_VARIANT, verify_files: bool = True, max_inputs: int = DEFAULT_MAX_INPUTS,
                 max_input_tokens: int = DEFAULT_MAX_INPUT_TOKENS):
        if local_batch < 1 or max_inputs < 1 or max_input_tokens < 1 or (threads is not None and threads < 1):
            raise ValueError("local_batch, max_inputs, max_input_tokens and threads are at least 1")
        self._local_batch = int(local_batch)
        self._threads = threads
        self._variant = variant
        self._verify = verify_files
        self._max_inputs = int(max_inputs)
        self._max_input_tokens = int(max_input_tokens)
        self._models: dict[str, _Model] = {}
        # model id -> the signature of the files a load refused: not hashed again until one of them changes.
        self._refused: dict[str, tuple] = {}
        self._lock = threading.Lock()

    # --- loading ---------------------------------------------------------------
    def _check_files(self, files: _Files) -> None:
        if any(path not in files.listed for path in (files.weights, TOKENIZER_FILE)):
            raise EmbedderUnavailable(FILES_MISMATCH)
        try:
            if any(os.path.getsize(files.at(path)) != size for path, (size, _) in files.listed.items()):
                raise EmbedderUnavailable(FILES_MISMATCH)
            for path, (_, digest) in files.listed.items():
                with open(files.at(path), "rb") as f:
                    if hashlib.file_digest(f, "sha256").hexdigest() != digest:
                        raise EmbedderUnavailable(FILES_MISMATCH)
        except OSError:
            raise EmbedderUnavailable(FILES_MISSING) from None

    def _json(self, files: _Files, path: str) -> dict:
        """One of the tokenizer's configuration files, {} without it. One the
        manifest does not list was not verified and is not read."""
        if self._verify and path not in files.listed:
            return {}
        try:
            with open(files.at(path), encoding="utf-8") as f:
                body = json.load(f)
        except (OSError, ValueError):
            return {}
        return body if isinstance(body, dict) else {}

    def _load(self, spec: ModelSpec, files: _Files, identity: tuple, pooling: str) -> _Model:
        try:
            import onnxruntime
            from tokenizers import Tokenizer
        except ImportError:
            raise EmbedderUnavailable(RUNTIME_MISSING) from None
        if self._verify:
            self._check_files(files)
        try:
            tokenizer = Tokenizer.from_file(files.at(TOKENIZER_FILE))
            pad_id, pad_left = _padding(tokenizer, self._json(files, TOKENIZER_CONFIG_FILE),
                                        self._json(files, SPECIAL_TOKENS_FILE), pooling)
            tokenizer.no_padding()
            tokenizer.enable_truncation(max_length=min(spec.max_tokens, self._max_input_tokens))
            options = onnxruntime.SessionOptions()
            if self._threads is not None:
                options.intra_op_num_threads = self._threads
            session = onnxruntime.InferenceSession(files.at(files.weights), sess_options=options,
                                                   providers=["CPUExecutionProvider"])
            inputs = tuple((i.name, _DTYPES[i.type], tuple(i.shape)) for i in session.get_inputs())
            outputs = tuple(o.name for o in session.get_outputs())
        except Exception as e:
            raise EmbedderUnavailable(LOAD_FAILED) from e
        known = (INPUT_IDS, ATTENTION_MASK, TOKEN_TYPE_IDS, POSITION_IDS)
        if any(name not in known and not name.startswith(PAST_PREFIX) for name, _, _ in inputs):
            raise EmbedderUnavailable(LOAD_FAILED)
        return _Model(identity, session, tokenizer, inputs, outputs, pad_id, pad_left)

    def _model(self, spec: ModelSpec, pooling: str) -> _Model:
        files = _files(spec, self._variant)
        identity = (files.root, files.weights, spec.revision, spec.max_tokens, pooling)
        model = self._models.get(spec.id)
        if model is not None and model.identity == identity:
            return model
        with self._lock:
            model = self._models.get(spec.id)
            if model is not None and model.identity == identity:
                return model
            signature = files.signature()
            if signature is None:
                raise EmbedderUnavailable(FILES_MISSING)
            if self._refused.get(spec.id) == signature:
                raise EmbedderUnavailable(FILES_MISMATCH)
            try:
                model = self._load(spec, files, identity, pooling)
            except EmbedderUnavailable as e:
                if str(e) == FILES_MISMATCH:
                    self._refused[spec.id] = signature
                logger.warning("onnx_model_unavailable model=%s code=%s", spec.id, e)
                raise
            self._models[spec.id] = model
            return model

    # --- running -----------------------------------------------------------------
    def _feed(self, model: _Model, encodings: Sequence[Any]) -> tuple[dict, Any]:
        """(the inputs the graph declares, the attention mask) of one batch."""
        import numpy as np

        width = max(len(e.ids) for e in encodings)
        ids = np.full((len(encodings), width), model.pad_id or 0, dtype=np.int64)
        mask = np.zeros_like(ids)
        types = np.zeros_like(ids)
        for row, encoding in enumerate(encodings):
            size = len(encoding.ids)
            span = slice(width - size, width) if model.pad_left else slice(0, size)
            ids[row, span] = encoding.ids
            mask[row, span] = 1
            types[row, span] = encoding.type_ids
        # A position counts the real tokens before it, so padding on the left moves none of them.
        values = {INPUT_IDS: ids, ATTENTION_MASK: mask, TOKEN_TYPE_IDS: types,
                  POSITION_IDS: np.maximum(np.cumsum(mask, axis=1) - 1, 0)}
        feed = {}
        for name, dtype, shape in model.inputs:
            if name in values:
                feed[name] = values[name].astype(dtype)
            else:
                # A decoder export requires the keys and values of the tokens before these; there are none.
                sizes = [len(encodings), *(size if isinstance(size, int) else 0 for size in shape[1:])]
                feed[name] = np.zeros(sizes, dtype=dtype)
        return feed, mask

    def _vectors(self, model: _Model, encodings: Sequence[Any], pooling: str):
        import numpy as np

        feed, mask = self._feed(model, encodings)
        if pooling == POOL_CLS and POOLED_OUTPUT in model.outputs:
            (pooled,) = model.session.run([POOLED_OUTPUT], feed)
            return np.asarray(pooled, dtype=np.float32)
        output = next((name for name in HIDDEN_OUTPUTS if name in model.outputs), model.outputs[0])
        (hidden,) = model.session.run([output], feed)
        hidden = np.asarray(hidden, dtype=np.float32)
        # The mask, not a token id, tells padding from text: a model may pad with the token that ends its texts.
        if pooling == POOL_CLS:
            return hidden[np.arange(len(encodings)), np.argmax(mask, axis=1), :]
        if pooling == POOL_LAST:
            # _padding puts it on the left for this pooling, so every text ends in the last column.
            return hidden[:, -1, :]
        weights = mask[:, :, None].astype(np.float32)
        return (hidden * weights).sum(axis=1) / weights.sum(axis=1)

    def _run(self, model: _Model, texts: Sequence[str], spec: ModelSpec, pooling: str, prefix: str) -> EmbedResult:
        import numpy as np

        # An unpaired surrogate has no UTF-8 form, which is what the tokenizer reads.
        prepared = [((prefix + text) or EMPTY_INPUT).encode("utf-8", "replace").decode("utf-8") for text in texts]
        try:
            encodings = [model.tokenizer.encode(text) for text in prepared]
            if not all(e.ids for e in encodings):
                raise EmbeddingError("bad_response", f"{spec.id}: a text without tokens")
            size = self._local_batch if model.pad_id is not None else 1
            order = sorted(range(len(texts)), key=lambda i: len(encodings[i].ids))
            out: list = [None] * len(texts)
            for start in range(0, len(order), size):
                batch = order[start:start + size]
                vectors = self._vectors(model, [encodings[i] for i in batch], pooling)
                norms = np.linalg.norm(vectors, axis=1, keepdims=True)
                if vectors.shape != (len(batch), spec.dims) or not np.isfinite(norms).all() or not norms.all():
                    raise EmbeddingError("bad_response", f"{spec.id}: not {spec.dims}-dimension vectors")
                for i, vector in zip(batch, vectors / norms):
                    out[i] = vector.tolist()
        except EmbeddingError:
            raise
        except Exception as e:
            raise EmbedderUnavailable(RUN_FAILED) from e
        return EmbedResult(out, sum(len(e.ids) for e in encodings), 1)

    # --- the port ------------------------------------------------------------------
    def embed(self, texts: Sequence[str], *, spec: ModelSpec, key: Optional[str] = None,
              input_type: str = INPUT_DOCUMENT, groups: Optional[Sequence[int]] = None) -> EmbedResult:
        if input_type not in (INPUT_DOCUMENT, INPUT_QUERY):
            raise ValueError(f"input_type is {INPUT_DOCUMENT} or {INPUT_QUERY}")
        texts = list(texts)
        labels = {"vendor": self.name, "model": spec.id}
        try:
            pooling = _check_model(spec)
            if not texts:
                return EmbedResult([], 0, 0)
            model = self._model(spec, pooling)
            prefix = (spec.query_prefix if input_type == INPUT_QUERY else spec.document_prefix) or ""
            metrics.count(metrics.EMBED_REQUESTS, **labels)
            with metrics.timed(metrics.EMBED_LATENCY, **labels):
                result = self._run(model, texts, spec, pooling, prefix)
        except EmbeddingError as e:
            code = str(e) if isinstance(e, EmbedderUnavailable) else e.code
            metrics.count(metrics.ADAPTER_ERRORS, adapter=self.name, operation="embed", code=code)
            raise
        metrics.count(metrics.EMBED_TOKENS, result.tokens, **labels)
        metrics.count(metrics.ADAPTER_CALLS, adapter=self.name, operation="embed")
        return result

    def limits(self, spec: ModelSpec) -> Limits:
        return Limits(max_inputs=self._max_inputs)

    def available(self, spec: ModelSpec, key: Optional[str] = None) -> bool:
        """Whether the model's folder holds the variant's files, each of the
        size the manifest lists, and no load refused them."""
        try:
            _check_model(spec)
            files = _files(spec, self._variant)
        except EmbeddingError:
            return False
        signature = files.signature()
        if signature is None or self._refused.get(spec.id) == signature:
            return False
        return not self._verify or all(files.listed.get(path, (size,))[0] == size for path, size, _ in signature)
