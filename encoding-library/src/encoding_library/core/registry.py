"""What the library knows about an embedding model, from one schema.

The cloud keeps a model's row in the EmbeddingModelRegistry table
(adapters.dynamo_registry); the Mac keeps a manifest.json beside the model's
files. Both load into ModelSpec, and nothing else in the library names a
model.

A model id is `<vendor>/<name>` for a hosted model (`voyage/voyage-4-large`)
and the bare name for a local one (`granite-embedding-small-english-r2`),
whose vendor is `onnx`.
"""
import json
import os
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping, Optional, Protocol

LOCAL_VENDOR = "onnx"
SPLITTER = "recursive/v1"
# The Lambda's splitter counts tokens with tiktoken's gpt2 encoding (LangChain's from_tiktoken_encoder default).
ENCODER = "gpt2"
DEFAULT_CHUNK_SIZE_TOKENS = 1000
DEFAULT_CHUNK_OVERLAP_TOKENS = 200


class UnknownModel(KeyError):
    pass


def split_model_id(model_id: str) -> tuple[str, str]:
    """(vendor, name) of a model id."""
    if not isinstance(model_id, str) or not model_id.strip():
        raise UnknownModel(model_id)
    if "/" in model_id:
        vendor, name = model_id.split("/", 1)
        if vendor.strip() and name.strip():
            return vendor.strip(), name.strip()
        raise UnknownModel(model_id)
    return LOCAL_VENDOR, model_id.strip()


@dataclass(frozen=True)
class ChunkParams:
    """How an index's text was cut. Stored with every index; a change is a re-embed."""
    size_tokens: int = DEFAULT_CHUNK_SIZE_TOKENS
    overlap_tokens: int = DEFAULT_CHUNK_OVERLAP_TOKENS
    splitter: str = SPLITTER
    encoder: str = ENCODER

    def as_dict(self) -> dict:
        return {"splitter": self.splitter, "size_tokens": self.size_tokens,
                "overlap_tokens": self.overlap_tokens, "encoder": self.encoder}


@dataclass(frozen=True)
class ModelSpec:
    id: str
    vendor: str
    name: str
    dims: int
    max_tokens: int
    chunk_size_tokens: int = DEFAULT_CHUNK_SIZE_TOKENS
    chunk_overlap_tokens: int = DEFAULT_CHUNK_OVERLAP_TOKENS
    pooling: Optional[str] = None
    query_prefix: Optional[str] = None
    document_prefix: Optional[str] = None
    batch_capable: bool = False
    # A chunk's vector carries its document's context: the chunks of a document are embedded together.
    contextual: bool = False
    revision: Optional[str] = None
    floor: Optional[float] = None
    # The name of the vector space, where several models share one (Voyage's 4 series): a question embedded with any of
    # them finds the vectors of all of them. None: the model's own.
    family: Optional[str] = None
    # Adapter-specific facts (a local model's folder, variant files and their hashes).
    extra: Mapping[str, Any] = field(default_factory=dict)

    @property
    def chunk_params(self) -> ChunkParams:
        return ChunkParams(self.chunk_size_tokens, self.chunk_overlap_tokens)

    @property
    def space(self) -> tuple[str, int]:
        """Two models' vectors can be compared when this is equal."""
        return (self.family or self.id, self.dims)


class ModelRegistry(Protocol):
    def spec(self, model_id: str) -> ModelSpec:
        """The model's spec; UnknownModel when the registry has none."""

    def models(self) -> list[str]: ...


class StaticRegistry:
    def __init__(self, specs: Iterable[ModelSpec] = ()):
        self._specs = {s.id: s for s in specs}

    def add(self, spec: ModelSpec) -> None:
        self._specs[spec.id] = spec

    def spec(self, model_id: str) -> ModelSpec:
        try:
            return self._specs[model_id]
        except KeyError:
            raise UnknownModel(model_id) from None

    def models(self) -> list[str]:
        return sorted(self._specs)


def spec_from_manifest(manifest: Mapping[str, Any], model_dir: Optional[str] = None) -> ModelSpec:
    """A Mac model manifest (desktop-app/src/models/types.ts ModelManifest) as a ModelSpec."""
    model_id = manifest.get("id")
    if not isinstance(model_id, str) or not model_id:
        raise UnknownModel("a manifest without an id")
    vendor, name = split_model_id(model_id)
    max_tokens = int(manifest.get("maxTokens") or 0)
    if not manifest.get("dims") or max_tokens <= 0:
        raise UnknownModel(f"{model_id}: the manifest needs dims and maxTokens")
    source = manifest.get("source") or {}
    # Every model is cut as the hosted ones are unless its manifest says otherwise, so a
    # text has the same chunks on every host; only a shorter window makes them smaller.
    size = int(manifest.get("chunkSizeTokens") or min(DEFAULT_CHUNK_SIZE_TOKENS, max_tokens))
    overlap = manifest.get("chunkOverlapTokens")
    return ModelSpec(
        id=model_id, vendor=vendor, name=name, dims=int(manifest["dims"]), max_tokens=max_tokens,
        chunk_size_tokens=size,
        chunk_overlap_tokens=(size * DEFAULT_CHUNK_OVERLAP_TOKENS // DEFAULT_CHUNK_SIZE_TOKENS if overlap is None
                              else int(overlap)),
        pooling=manifest.get("pooling"), query_prefix=manifest.get("queryPrefix") or None,
        document_prefix=manifest.get("documentPrefix") or None, batch_capable=False,
        contextual=bool(manifest.get("contextual")),
        revision=source.get("revision"), floor=manifest.get("floor"), family=manifest.get("family") or None,
        extra={"model_dir": model_dir, "variants": dict(manifest.get("variants") or {}),
               "files": list(manifest.get("files") or [])},
    )


class ManifestRegistry:
    """The models installed under the given folders, each `<dir>/<model id>/manifest.json`.
    A later folder's copy of a model wins (the Mac lists bundled, then downloaded)."""

    def __init__(self, models_dirs: Iterable[str]):
        self._dirs = [d for d in models_dirs if d]
        self._specs: Optional[dict[str, ModelSpec]] = None

    def reload(self) -> None:
        self._specs = None

    def _load(self) -> dict[str, ModelSpec]:
        if self._specs is None:
            specs: dict[str, ModelSpec] = {}
            for root in self._dirs:
                try:
                    names = sorted(os.listdir(root))
                except OSError:
                    continue
                for name in names:
                    model_dir = os.path.join(root, name)
                    try:
                        with open(os.path.join(model_dir, "manifest.json"), encoding="utf-8") as f:
                            spec = spec_from_manifest(json.load(f), model_dir)
                    except (OSError, ValueError, UnknownModel):
                        continue
                    specs[spec.id] = spec
            self._specs = specs
        return self._specs

    def spec(self, model_id: str) -> ModelSpec:
        try:
            return self._load()[model_id]
        except KeyError:
            raise UnknownModel(model_id) from None

    def models(self) -> list[str]:
        return sorted(self._load())


class ChainRegistry:
    """The first registry that knows the model answers."""

    def __init__(self, *registries: ModelRegistry):
        self._registries = registries

    def spec(self, model_id: str) -> ModelSpec:
        for registry in self._registries:
            try:
                return registry.spec(model_id)
            except UnknownModel:
                continue
        raise UnknownModel(model_id)

    def models(self) -> list[str]:
        return sorted({m for r in self._registries for m in r.models()})
