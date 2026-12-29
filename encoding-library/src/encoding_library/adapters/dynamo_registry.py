"""ModelRegistry over the EmbeddingModelRegistry table: one row per model,
keyed (modelType, modelName), that tunes how text is cut for it and may
describe a model the library does not know.

Attributes, all optional: chunkSize, chunkOverlap (tokens), dims, maxTokens,
floor, family, batchCapable, contextual, queryPrefix, documentPrefix. A row's
attributes stand over HOSTED_MODELS, else over what `fallback` says of the model. A model
neither knows is described by a row with dims and maxTokens.

Chunking never depends on the table being reachable: a lookup that fails
answers with the model's last row read, else without one, and is tried again
soon. An attribute that cannot be used is ignored. Both are counted and logged
by code.
"""
import logging
import math
import threading
import time
from dataclasses import dataclass, replace
from typing import Any, Mapping, Optional

from encoding_library.adapters._documents import as_int
from encoding_library.adapters.dynamo_records import plain_item
from encoding_library.core import metrics
from encoding_library.core.registry import (
    DEFAULT_CHUNK_OVERLAP_TOKENS, DEFAULT_CHUNK_SIZE_TOKENS, LOCAL_VENDOR, ModelRegistry, ModelSpec, UnknownModel,
    split_model_id,
)

logger = logging.getLogger(__name__)

ADAPTER = "dynamo_registry"
CODE_ROW_INVALID = "MODEL_ROW_INVALID"
DEFAULT_TTL_SECONDS = 300.0
# How soon a failed lookup is tried again, when the TTL is longer.
RETRY_SECONDS = 15.0
DEFAULT_TIMEOUT_SECONDS = 2.0

# model id -> (dims, max tokens of one input, whether it is contextual). A contextual
# model's input is a document: its chunks together stay within the max tokens.
HOSTED_MODELS: Mapping[str, tuple[int, int, bool]] = {
    "voyage/voyage-4-large": (1024, 32_000, False),
    "voyage/voyage-4": (1024, 32_000, False),
    "voyage/voyage-context-4": (1024, 32_000, True),
    "openai/text-embedding-3-small": (1536, 8191, False),
    "openai/text-embedding-3-large": (3072, 8191, False),
    "openai/text-embedding-ada-002": (1536, 8191, False),
}
# "All embeddings created with the 4 series are compatible with each other" (docs.voyageai.com/docs/embeddings), which
# names these models. It does not name voyage-context-4.
VOYAGE_4 = "voyage-4"
FAMILIES: Mapping[str, str] = {f"voyage/{name}": VOYAGE_4 for name in ("voyage-4-large", "voyage-4", "voyage-4-lite",
                                                                       "voyage-4-nano")}


def hosted_spec(model_id: str) -> Optional[ModelSpec]:
    """A model of HOSTED_MODELS as it is without a row, None for any other."""
    if model_id not in HOSTED_MODELS:
        return None
    vendor, name = split_model_id(model_id)
    dims, max_tokens, contextual = HOSTED_MODELS[model_id]
    return ModelSpec(id=model_id, vendor=vendor, name=name, dims=dims, max_tokens=max_tokens, batch_capable=True,
                     contextual=contextual, family=FAMILIES.get(model_id))


@dataclass(frozen=True)
class _Read:
    """One lookup's answer: the row (empty when the model has none), good until `until`."""
    row: Mapping[str, Any]
    until: float


def _id_of(vendor: str, name: str, model_id: str) -> str:
    return f"{vendor}/{name}" if "/" in model_id else name


class DynamoRegistry:
    def __init__(self, table_name: str, *, client=None, ttl_seconds: float = DEFAULT_TTL_SECONDS,
                 fallback: Optional[ModelRegistry] = None, timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
                 clock=time.monotonic):
        """`timeout_seconds` bounds a lookup by the client made when none is given."""
        if not table_name:
            raise ValueError("the registry needs its table's name")
        self._table = table_name
        self._client_value = client
        self._ttl = max(0.0, float(ttl_seconds))
        self._fallback = fallback
        self._timeout = float(timeout_seconds)
        self._clock = clock
        self._lock = threading.Lock()
        self._reads: dict[tuple[str, str], _Read] = {}

    def spec(self, model_id: str) -> ModelSpec:
        with metrics.adapter_call(ADAPTER, "spec"):
            vendor, name = split_model_id(model_id)
            model_id = _id_of(vendor, name, model_id)
            row, just_read = self._row(vendor, name)
            attributes = _Attributes(row)
            try:
                return self._merged(self._known(model_id), attributes, model_id, vendor, name)
            finally:
                if just_read:
                    attributes.report()

    def models(self) -> list[str]:
        """The hosted models, the fallback's, and those a row has described so
        far: the table is read by key and never listed."""
        with metrics.adapter_call(ADAPTER, "models"):
            with self._lock:
                described = {name if vendor == LOCAL_VENDOR else f"{vendor}/{name}"
                             for (vendor, name), read in self._reads.items()
                             if as_int(read.row.get("dims")) and as_int(read.row.get("maxTokens"))}
            return sorted({*HOSTED_MODELS, *described, *(self._fallback.models() if self._fallback is not None else ())})

    # --- what is known without the table ---------------------------------------
    def _known(self, model_id: str) -> Optional[ModelSpec]:
        hosted = hosted_spec(model_id)
        if hosted is not None or self._fallback is None:
            return hosted
        try:
            return self._fallback.spec(model_id)
        except UnknownModel:
            return None

    # --- the row ---------------------------------------------------------------
    def _row(self, vendor: str, name: str) -> tuple[Mapping[str, Any], bool]:
        """(the model's row, whether the table was asked for it just now)."""
        key = (vendor, name)
        with self._lock:
            read = self._reads.get(key)
        now = self._clock()
        if read is not None and now < read.until:
            return read.row, False
        try:
            with metrics.adapter_call(ADAPTER, "get_row"):
                response = self._client().get_item(TableName=self._table, Key={"modelType": {"S": vendor},
                                                                               "modelName": {"S": name}})
                fresh = _Read(plain_item(response.get("Item") or {}), now + self._ttl)
        except Exception as e:
            logger.warning("registry.row_unavailable code=%s", type(e).__name__)
            fresh = _Read(read.row if read is not None else {}, now + min(self._ttl, RETRY_SECONDS))
        with self._lock:
            self._reads[key] = fresh
        return fresh.row, True

    def _client(self):
        with self._lock:
            if self._client_value is None:
                import boto3
                from botocore.config import Config

                self._client_value = boto3.client("dynamodb", config=Config(
                    connect_timeout=self._timeout, read_timeout=self._timeout, retries={"total_max_attempts": 2}))
            return self._client_value

    # --- the two together ------------------------------------------------------
    @staticmethod
    def _merged(base: Optional[ModelSpec], attributes: "_Attributes", model_id: str, vendor: str, name: str) -> ModelSpec:
        dims, max_tokens = attributes.integer("dims", 1), attributes.integer("maxTokens", 1)
        if base is None:
            if dims is None or max_tokens is None:
                raise UnknownModel(model_id)
            size = min(DEFAULT_CHUNK_SIZE_TOKENS, max_tokens)
            base = ModelSpec(id=model_id, vendor=vendor, name=name, dims=dims, max_tokens=max_tokens,
                             chunk_size_tokens=size,
                             chunk_overlap_tokens=size * DEFAULT_CHUNK_OVERLAP_TOKENS // DEFAULT_CHUNK_SIZE_TOKENS,
                             family=FAMILIES.get(model_id))
        changes = {"dims": dims, "max_tokens": max_tokens, "floor": attributes.fraction("floor"),
                   "batch_capable": attributes.flag("batchCapable"), "contextual": attributes.flag("contextual"),
                   "family": attributes.text("family"), "query_prefix": attributes.text("queryPrefix"),
                   "document_prefix": attributes.text("documentPrefix")}
        size, overlap = attributes.integer("chunkSize", 1), attributes.integer("chunkOverlap", 0)
        if size is not None or overlap is not None:
            size = base.chunk_size_tokens if size is None else size
            overlap = base.chunk_overlap_tokens if overlap is None else overlap
            if overlap <= size:
                changes.update(chunk_size_tokens=size, chunk_overlap_tokens=overlap)
            else:
                attributes.invalid.append("chunkOverlap")
        return replace(base, **{field: value for field, value in changes.items() if value is not None})


class _Attributes:
    """A row's attributes by type; one of another type, or out of range, is None and noted as invalid."""

    def __init__(self, row: Mapping[str, Any]):
        self._row = row
        self.invalid: list[str] = []

    def _note(self, name: str, value):
        if value is None and self._row.get(name) is not None:
            self.invalid.append(name)
        return value

    def integer(self, name: str, least: int) -> Optional[int]:
        raw = self._row.get(name)
        value = as_int(raw) if isinstance(raw, (int, float)) else None
        return self._note(name, value if value is not None and value >= least else None)

    def fraction(self, name: str) -> Optional[float]:
        raw = self._row.get(name)
        number = isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw)
        return self._note(name, float(raw) if number and -1 <= raw <= 1 else None)

    def flag(self, name: str) -> Optional[bool]:
        raw = self._row.get(name)
        return self._note(name, raw if isinstance(raw, bool) else None)

    def text(self, name: str) -> Optional[str]:
        raw = self._row.get(name)
        return self._note(name, raw if isinstance(raw, str) else None)

    def report(self) -> None:
        if self.invalid:
            logger.warning("registry.row_invalid code=%s attributes=%s", CODE_ROW_INVALID, ",".join(sorted(self.invalid)))
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation="spec", code=CODE_ROW_INVALID)
