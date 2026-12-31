"""The VectorIndex port on Amazon S3 Vectors. NOT USED IN PRODUCTION.

This module exists to hold the port to a store that is not Milvus-shaped: it
maps every port call to S3 Vectors API arguments and has never called AWS.
Without an explicit `client` every method raises NotImplementedError before
anything else happens, and boto3 is never imported here (a host that enables
it builds `boto3.client("s3vectors")` itself and passes it in).

The mapping:

* one index per (kind, model), `<prefix>.<kind>.<sha256 of the model id, 16 hex>`,
  cosine, float32; its tags record the model, its revision and the chunk
  parameters of the first write;
* a chunk's key is the JSON array [partition, item key, n]; its filterable
  metadata is partition, key, version and, when the row has them, scope,
  parent and created_at; the row's meta is one non-filterable JSON string;
* a search is one QueryVectors per kind, filtered on the partition (and
  keys, scopes, parents), or several when the keys are many; a cosine is
  1 - the distance S3 Vectors answers;
* S3 Vectors has no delete by filter and no count: replacing an item's
  chunks, deleting a partition's rows and counting them walk the index with
  ListVectors. That cost is why this is a stub.

Not verified against AWS: the distance convention, the largest topK, how many
values one filter takes, and that DeleteVectors ignores a key that is not
there.
"""
import hashlib
import itertools
import json
import logging
import re
from typing import Any, Callable, Iterator, Mapping, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.index.vectors import CurrentText, nearness
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import ChunkRef, CollectionInfo, VectorHit, VectorRow

logger = logging.getLogger(__name__)

ADAPTER = "s3vectors"
NOT_ENABLED = "s3vectors is not enabled"
MISMATCH_REVISION = "revision"
MISMATCH_CHUNK_PARAMS = "chunk_params"

DEFAULT_INDEX_PREFIX = "rag"
DISTANCE_METRIC = "cosine"
DATA_TYPE = "float32"
META_KEY = "meta"
# The API's own ceilings (PutVectors, DeleteVectors and ListVectors per call; an index name).
MAX_PUT = 500
MAX_DELETE = 500
MAX_LIST = 1000
MAX_GET = 100
MAX_INDEX_NAME = 63
DEFAULT_MAX_TOP_K = 100
DEFAULT_MAX_FILTER_KEYS = 500

TAG_MODEL = "rag-model"
TAG_REVISION = "rag-revision"
_PARAM_TAGS = {"splitter": "rag-splitter", "size_tokens": "rag-size-tokens", "overlap_tokens": "rag-overlap-tokens",
               "encoder": "rag-encoder"}
_INT_PARAMS = ("size_tokens", "overlap_tokens")

_NAME_PART = re.compile(r"[a-z0-9][a-z0-9-]*")
_NOT_FOUND = "NotFoundException"
_CONFLICT = "ConflictException"


def _error_code(error: Exception) -> Optional[str]:
    response = getattr(error, "response", None)
    return ((response or {}).get("Error") or {}).get("Code") if isinstance(response, dict) else None


def _name_part(value: str, what: str) -> str:
    if not isinstance(value, str) or not _NAME_PART.fullmatch(value):
        raise ValueError(f"{what} is lowercase letters, digits and dashes")
    return value


def vector_key(partition: str, key: str, n: int) -> str:
    return json.dumps([partition, key, int(n)], separators=(",", ":"), ensure_ascii=False)


def parse_vector_key(value: str) -> Optional[tuple[str, str, int]]:
    try:
        partition, key, n = json.loads(value)
    except (ValueError, TypeError):
        return None
    return (partition, key, int(n)) if isinstance(partition, str) and isinstance(key, str) else None


def index_tags(spec: ModelSpec) -> dict[str, str]:
    tags = {TAG_MODEL: spec.id, TAG_REVISION: spec.revision or ""}
    for name, value in spec.chunk_params.as_dict().items():
        tags[_PARAM_TAGS[name]] = str(value)
    return tags


def _recorded(tags: dict) -> tuple[bool, Optional[str], dict]:
    """(whether a revision is recorded, the revision, the chunk parameters) of an index's tags."""
    params: dict[str, Any] = {}
    for name, tag in _PARAM_TAGS.items():
        if tag in tags:
            params[name] = int(tags[tag]) if name in _INT_PARAMS else tags[tag]
    return TAG_REVISION in tags, (tags.get(TAG_REVISION) or None), params


class S3Vectors:
    def __init__(self, bucket: str, *, index_prefix: str = DEFAULT_INDEX_PREFIX, client: Any = None,
                 max_top_k: int = DEFAULT_MAX_TOP_K, max_filter_keys: int = DEFAULT_MAX_FILTER_KEYS):
        self._bucket = bucket
        self._prefix = _name_part(index_prefix, "an index prefix")
        self._client = client
        self._max_top_k = max(1, int(max_top_k))
        self._max_filter_keys = max(1, int(max_filter_keys))

    def _require(self):
        if self._client is None:
            raise NotImplementedError(NOT_ENABLED)
        return self._client

    # --- indexes ---------------------------------------------------------------
    def index_name(self, kind: str, model: str) -> str:
        name = f"{self._prefix}.{_name_part(kind, 'a kind')}.{hashlib.sha256(model.encode('utf-8')).hexdigest()[:16]}"
        if len(name) > MAX_INDEX_NAME:
            raise ValueError(f"an index name is at most {MAX_INDEX_NAME} characters")
        return name

    def _index(self, client, name: str) -> Optional[dict]:
        try:
            return client.get_index(vectorBucketName=self._bucket, indexName=name)["index"]
        except Exception as e:
            if _error_code(e) == _NOT_FOUND:
                return None
            raise

    def _indexes(self, client, kind: Optional[str], model: Optional[str]) -> list[str]:
        """The names of the indexes of a kind (or every kind), of a model (or every model)."""
        if kind is not None and not _NAME_PART.fullmatch(kind):
            return []
        if kind is not None and model is not None:
            name = self.index_name(kind, model)
            return [name] if self._index(client, name) is not None else []
        prefix = f"{self._prefix}." if kind is None else f"{self._prefix}.{kind}."
        suffix = None if model is None else "." + hashlib.sha256(model.encode("utf-8")).hexdigest()[:16]
        names, token = [], None
        while True:
            page = client.list_indexes(vectorBucketName=self._bucket, prefix=prefix,
                                       **({"nextToken": token} if token else {}))
            names += [i["indexName"] for i in page.get("indexes") or () if suffix is None or i["indexName"].endswith(suffix)]
            token = page.get("nextToken")
            if not token:
                return names

    def _ensure(self, client, kind: str, spec: ModelSpec) -> str:
        name = self.index_name(kind, spec.id)
        index = self._index(client, name)
        if index is None:
            try:
                client.create_index(vectorBucketName=self._bucket, indexName=name, dataType=DATA_TYPE,
                                    dimension=spec.dims, distanceMetric=DISTANCE_METRIC,
                                    metadataConfiguration={"nonFilterableMetadataKeys": [META_KEY]}, tags=index_tags(spec))
                return name
            except Exception as e:
                # A concurrent writer created it between the two calls; anything else is a failure.
                if _error_code(e) != _CONFLICT:
                    raise
                index = self._index(client, name) or {}
        if index.get("dimension") is not None and int(index["dimension"]) != spec.dims:
            raise ValueError(f"{spec.id} is indexed with {index['dimension']} dimensions, not {spec.dims}")
        recorded, revision, params = _recorded(self._tags(client, index))
        mismatch = None
        if recorded and revision != spec.revision:
            mismatch = MISMATCH_REVISION
        elif params and params != spec.chunk_params.as_dict():
            mismatch = MISMATCH_CHUNK_PARAMS
        if mismatch is not None:
            metrics.count(metrics.COLLECTION_PARAM_MISMATCH, adapter=ADAPTER, kind=kind, model=spec.id, code=mismatch)
            logger.warning("collection_param_mismatch adapter=%s kind=%s code=%s", ADAPTER, kind, mismatch)
        return name

    def _tags(self, client, index: dict) -> dict:
        arn = index.get("indexArn")
        return dict(client.list_tags_for_resource(resourceArn=arn).get("tags") or {}) if arn else {}

    def _list(self, client, name: str, **options) -> Iterator[tuple[dict, tuple[str, str, int]]]:
        """Every vector of an index, with its (partition, item key, n)."""
        token = None
        while True:
            page = client.list_vectors(vectorBucketName=self._bucket, indexName=name, maxResults=MAX_LIST, **options,
                                       **({"nextToken": token} if token else {}))
            for vector in page.get("vectors") or ():
                parsed = parse_vector_key(vector["key"])
                if parsed is not None:
                    yield vector, parsed
            token = page.get("nextToken")
            if not token:
                return

    def _walk(self, client, name: str) -> Iterator[tuple[str, tuple[str, str, int]]]:
        """Every vector key of an index, with its (partition, item key, n)."""
        return ((vector["key"], parsed) for vector, parsed in self._list(client, name))

    def _remove(self, client, name: str, keys: Sequence[str]) -> int:
        for start in range(0, len(keys), MAX_DELETE):
            client.delete_vectors(vectorBucketName=self._bucket, indexName=name, keys=list(keys[start:start + MAX_DELETE]))
        return len(keys)

    def _versions(self, client, name: str, partition: str, keys: Sequence[str]) -> dict[str, Optional[int]]:
        """By each item's first chunk: an item is written whole."""
        found: dict[str, Optional[int]] = {}
        for start in range(0, len(keys), MAX_GET):
            answer = client.get_vectors(vectorBucketName=self._bucket, indexName=name, returnMetadata=True,
                                        keys=[vector_key(partition, key, 0) for key in keys[start:start + MAX_GET]])
            for vector in answer.get("vectors") or ():
                parsed = parse_vector_key(vector["key"])
                version = (vector.get("metadata") or {}).get("version")
                if parsed is not None:
                    found[parsed[1]] = None if version is None else int(version)
        return found

    # --- the port --------------------------------------------------------------
    def upsert(self, partition: str, kind: str, spec: ModelSpec, rows: Sequence[VectorRow]) -> int:
        with metrics.adapter_call(ADAPTER, "upsert"):
            client = self._require()
            vectors = []
            for row in rows:
                if len(row.vector) != spec.dims:
                    raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
                metadata: dict[str, Any] = {"partition": partition, "key": row.key, "version": int(row.version)}
                for name, value in (("scope", row.scope), ("parent", row.parent), ("created_at", row.created_at)):
                    if value is not None:
                        metadata[name] = value
                if row.meta:
                    metadata[META_KEY] = json.dumps(dict(row.meta))
                if row.made_from:
                    metadata["made_from"] = row.made_from
                vectors.append({"key": vector_key(partition, row.key, row.n),
                                "data": {DATA_TYPE: [float(x) for x in row.vector]}, "metadata": metadata})
            if not vectors:
                return 0
            name = self._ensure(client, kind, spec)
            items = {row.key for row in rows}
            kept = {v["key"] for v in vectors}
            stale = [key for key, (owner, item, _) in self._walk(client, name)
                     if owner == partition and item in items and key not in kept]
            self._remove(client, name, stale)
            for start in range(0, len(vectors), MAX_PUT):
                client.put_vectors(vectorBucketName=self._bucket, indexName=name, vectors=vectors[start:start + MAX_PUT])
            return len(vectors)

    def delete(self, partition: str, kind: Optional[str] = None, *, keys: Optional[Sequence[str]] = None,
               model: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "delete"):
            client = self._require()
            if keys is not None and kind is None:
                raise ValueError("deleting by keys needs the kind")
            wanted = None if keys is None else set(keys)
            if wanted is not None and not wanted:
                return 0
            removed = 0
            for name in self._indexes(client, kind, model):
                gone = [key for key, (owner, item, _) in self._walk(client, name)
                        if owner == partition and (wanted is None or item in wanted)]
                removed += self._remove(client, name, gone)
            return removed

    def ready(self, partition: str, spec: ModelSpec) -> None:
        with metrics.adapter_call(ADAPTER, "ready"):
            self._indexes(self._require(), None, spec.id)

    def delete_outdated(self, partition: str, kind: str, items: Mapping[str, CurrentText], *, besides: ModelSpec,
                        sure: Callable[[], bool]) -> int:
        """By their version: an index's metadata is not given the text."""
        with metrics.adapter_call(ADAPTER, "delete_outdated"):
            client = self._require()
            ours, gone = self.index_name(kind, besides.id), {}
            for name in self._indexes(client, kind, None):
                if name != ours:
                    held = self._versions(client, name, partition, list(items))
                    if old := {key for key, version in held.items() if not items[key].has(version, None)}:
                        gone[name] = old
            if not gone or not sure():
                return 0
            return sum(self._remove(client, name, [key for key, (owner, item, _) in self._walk(client, name)
                                                   if owner == partition and item in old]) for name, old in gone.items())

    def search(self, partition: str, spec: ModelSpec, vector: Sequence[float], *,
               kinds: Optional[Sequence[str]] = None, scopes: Optional[Sequence[str]] = None,
               parents: Optional[Sequence[str]] = None, top_k: int = 50,
               keys: Optional[Sequence[str]] = None) -> list[VectorHit]:
        with metrics.adapter_call(ADAPTER, "search"):
            client = self._require()
            query = [float(x) for x in vector]
            if len(query) != spec.dims:
                raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
            if (not partition or not any(query) or top_k <= 0
                    or any(f is not None and not f for f in (kinds, scopes, parents, keys))):
                return []
            conditions = [{"partition": {"$in": [partition]}}]
            if scopes is not None:
                conditions.append({"scope": {"$in": list(dict.fromkeys(scopes))}})
            if parents is not None:
                conditions.append({"parent": {"$in": list(dict.fromkeys(parents))}})
            wanted = [None] if keys is None else list(dict.fromkeys(keys))
            filters = []
            for start in range(0, len(wanted), self._max_filter_keys):
                every = list(conditions)
                if keys is not None:
                    every.append({"key": {"$in": wanted[start:start + self._max_filter_keys]}})
                filters.append(every[0] if len(every) == 1 else {"$and": every})
            suffix = "." + hashlib.sha256(spec.id.encode("utf-8")).hexdigest()[:16]
            if kinds is None:
                names = self._indexes(client, None, spec.id)
            else:
                names = [name for kind in dict.fromkeys(kinds) for name in self._indexes(client, kind, spec.id)]
            hits: list[VectorHit] = []
            for name, metadata_filter in itertools.product(names, filters):
                kind = name[len(self._prefix) + 1:-len(suffix)]
                found = client.query_vectors(vectorBucketName=self._bucket, indexName=name, queryVector={DATA_TYPE: query},
                                             topK=min(top_k, self._max_top_k), filter=metadata_filter,
                                             returnMetadata=True, returnDistance=True)
                for item in found.get("vectors") or ():
                    parsed = parse_vector_key(item["key"])
                    if parsed is None or parsed[0] != partition:
                        continue
                    metadata = item.get("metadata") or {}
                    hits.append(VectorHit(ChunkRef(parsed[0], kind, parsed[1], parsed[2]), 1.0 - float(item["distance"]),
                                          metadata.get("scope"), metadata.get("parent"),
                                          json.loads(metadata[META_KEY]) if metadata.get(META_KEY) else {}))
            hits.sort(key=nearness)
            return hits[:top_k]

    def texts(self, partition: str, refs: Sequence[ChunkRef], spec: ModelSpec) -> dict[ChunkRef, str]:
        """None: an index's metadata is not given the text."""
        with metrics.adapter_call(ADAPTER, "texts"):
            self._require()
            return {}

    def count(self, partition: str, spec: ModelSpec, kind: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "count"):
            client = self._require()
            return sum(1 for name in self._indexes(client, kind, spec.id)
                       for _, (owner, _, _) in self._walk(client, name) if owner == partition)

    def versions(self, partition: str, spec: ModelSpec, kind: str, keys: Sequence[str]) -> dict[str, Optional[int]]:
        with metrics.adapter_call(ADAPTER, "versions"):
            client = self._require()
            wanted = list(dict.fromkeys(keys))
            found: dict[str, Optional[int]] = {}
            for name in self._indexes(client, kind, spec.id):
                found.update(self._versions(client, name, partition, wanted))
            return found

    def holds(self, partition: str, spec: ModelSpec, kind: str, key: str, made_from: str, chunks: int) -> bool:
        with metrics.adapter_call(ADAPTER, "holds"):
            client = self._require()
            names = self._indexes(client, kind, spec.id)
            if not names or not made_from or chunks < 1:
                return False
            # One more than there should be: an item that had more chunks before may have left some.
            asked, said = [vector_key(partition, key, n) for n in range(chunks + 1)], {}
            for start in range(0, len(asked), MAX_GET):
                answer = client.get_vectors(vectorBucketName=self._bucket, indexName=names[0], returnMetadata=True,
                                            keys=asked[start:start + MAX_GET])
                said.update({v["key"]: (v.get("metadata") or {}).get("made_from") for v in answer.get("vectors") or ()})
            return said == dict.fromkeys(asked[:chunks], made_from)

    def keys(self, partition: str, kind: str, *, parent: Optional[str] = None) -> dict[str, Optional[str]]:
        with metrics.adapter_call(ADAPTER, "keys"):
            client = self._require()
            found: dict[str, Optional[str]] = {}
            for name in self._indexes(client, kind, None):
                for vector, (owner, item, _) in self._list(client, name, returnMetadata=True):
                    under = (vector.get("metadata") or {}).get("parent")
                    if owner == partition and (parent is None or under == parent):
                        found[item] = under
            return found

    def models(self, partition: str, *, kinds: Optional[Sequence[str]] = None, besides: Sequence[ModelSpec] = ()) -> list[str]:
        with metrics.adapter_call(ADAPTER, "models"):
            client = self._require()
            names = [name for kind in ([None] if kinds is None else dict.fromkeys(kinds))
                     for name in self._indexes(client, kind, None)]
            found, left_out = set(), {spec.id for spec in besides}
            for name in names:
                model = self._tags(client, self._index(client, name) or {}).get(TAG_MODEL)
                if model and model not in found and model not in left_out and any(
                        owner == partition for _, (owner, _, _) in self._walk(client, name)):
                    found.add(model)
            return sorted(found)

    def describe(self, kind: str, spec: ModelSpec, *, partition: Optional[str] = None) -> Optional[CollectionInfo]:
        with metrics.adapter_call(ADAPTER, "describe"):
            client = self._require()
            if not _NAME_PART.fullmatch(kind):
                return None
            index = self._index(client, self.index_name(kind, spec.id))
            if index is None:
                return None
            _, revision, params = _recorded(self._tags(client, index))
            return CollectionInfo(kind, spec.id, int(index["dimension"]), revision, params)
