"""Every port in memory: the reference behaviour the conformance suite holds
the real adapters to, and the stores of a test or a throwaway index.

HashVendor embeds without a model: a text's vector is its tokens hashed into
`dims` buckets, unit length, so texts sharing words are near each other and
the same text is the same vector everywhere. For a contextual model a chunk's
vector also carries half of its whole document's, so a chunk embedded apart
from its document, or beside another one, gets another vector.
"""
import hashlib
import itertools
import math
import time
from collections import Counter
from dataclasses import replace
from typing import Iterator, Optional, Sequence

from encoding_library.core.embed.protocol import (
    INPUT_DOCUMENT, INPUT_QUERY, BatchInput, BatchJob, BatchLimits, BatchResult, BatchState, EmbedResult, Limits,
)
from encoding_library.core.index.vectors import nearness
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING, STATE_SUBMITTED, Hold, JobRow, PendingItem
from encoding_library.core.registry import ModelSpec
from encoding_library.core.search import terms as search_terms
from encoding_library.core.types import (
    Chunk, ChunkRef, CollectionInfo, Doc, Hit, Item, StoredChunk, TextHit, VectorHit, VectorRow,
)


def _allowed(value, wanted) -> bool:
    return wanted is None or value in wanted


class MemoryText:
    def __init__(self):
        self._items: dict[tuple[str, str, str], list[StoredChunk]] = {}

    def put(self, doc: Doc, chunks: Sequence[Chunk]) -> None:
        item = (doc.partition, doc.kind, doc.key)
        stored = self._items.get(item)
        if stored and stored[0].version > doc.version:
            return
        if not chunks:
            self._items.pop(item, None)
            return
        self._items[item] = [StoredChunk(ChunkRef(doc.partition, doc.kind, doc.key, c.n), c.text, doc.version,
                                         doc.scope, doc.parent, doc.created_at, dict(doc.meta)) for c in chunks]

    def remove(self, partition, kind, key) -> int:
        return len(self._items.pop((partition, kind, key), ()))

    def remove_partition(self, partition) -> int:
        gone = [item for item in self._items if item[0] == partition]
        return sum(len(self._items.pop(item)) for item in gone)

    def _candidates(self, partitions, kinds, scopes, parents, keys):
        for (partition, kind, key), chunks in self._items.items():
            if partition in partitions and _allowed(kind, kinds) and _allowed(key, keys):
                for chunk in chunks:
                    if _allowed(chunk.scope, scopes) and _allowed(chunk.parent, parents):
                        yield chunk

    def search(self, partitions, terms, *, kinds=None, scopes=None, parents=None, limit=50, match_all=True,
               identifier_words=(), keys=None) -> list[TextHit]:
        terms = list(terms)
        found: list[TextHit] = []
        seen: set[ChunkRef] = set()
        candidates = list(self._candidates(set(partitions), kinds, scopes, parents, keys))
        if terms:
            for chunk in candidates:
                matched = search_terms.matched_terms(chunk.text, terms, prefix_last=match_all)
                if matched == len(terms) or (not match_all and matched > 0):
                    held = search_terms.tokens(chunk.text)
                    frequency = sum(held.count(t) for t in terms) / (len(held) or 1)
                    found.append(TextHit(chunk, matched + frequency, matched))
                    seen.add(chunk.ref)
            found.sort(key=lambda h: (-h.rank, h.chunk.ref.key, h.chunk.ref.n))
        words = list(identifier_words)
        if words and len(found) < limit:
            for chunk in candidates:
                if chunk.ref not in seen and search_terms.identifier_matches(search_terms.identifiers(chunk.text), words):
                    matched = search_terms.matched_terms(chunk.text, terms, prefix_last=match_all)
                    found.append(TextHit(chunk, 0.0, matched))
        return found[:limit]

    def chunks(self, partition, kind, key) -> list[StoredChunk]:
        return list(self._items.get((partition, kind, key), ()))

    def get(self, refs) -> list[StoredChunk]:
        out = []
        for ref in refs:
            for chunk in self._items.get(ref.item, ()):
                if chunk.ref.n == ref.n:
                    out.append(chunk)
        return out

    def version(self, partition, kind, key) -> Optional[int]:
        stored = self._items.get((partition, kind, key))
        return stored[0].version if stored else None

    def items(self, partition, kind, *, parent=None, after=None, limit=500) -> list[tuple[str, int]]:
        keys = sorted(key for (p, k, key), chunks in self._items.items() if p == partition and k == kind
                      and (parent is None or chunks[0].parent == parent) and (after is None or key > after))
        return [(key, self._items[(partition, kind, key)][0].version) for key in keys[:max(0, limit)]]

    def count(self, partition, kind=None) -> int:
        kinds = None if kind is None else {kind}
        return sum(len(c) for (p, k, _), c in self._items.items() if p == partition and _allowed(k, kinds))


def _unit(vector: Sequence[float]) -> list[float]:
    norm = math.sqrt(sum(float(x) * float(x) for x in vector))
    return [float(x) / norm for x in vector] if norm else [0.0 for _ in vector]


class MemoryVectors:
    def __init__(self):
        # (model id, partition, kind, key) -> rows
        self._rows: dict[tuple[str, str, str, str], list[VectorRow]] = {}
        self._collections: dict[tuple[str, str], CollectionInfo] = {}

    def upsert(self, partition, kind, spec: ModelSpec, rows: Sequence[VectorRow]) -> int:
        self._collections.setdefault((kind, spec.id), CollectionInfo(kind, spec.id, spec.dims, spec.revision,
                                                                     spec.chunk_params.as_dict()))
        by_key: dict[str, list[VectorRow]] = {}
        for row in rows:
            if len(row.vector) != spec.dims:
                raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
            by_key.setdefault(row.key, []).append(row)
        for key, item_rows in by_key.items():
            self._rows[(spec.id, partition, kind, key)] = sorted(item_rows, key=lambda r: r.n)
        return len(rows)

    def ready(self, partition, spec: ModelSpec) -> None:
        """A dict takes everything."""

    def delete(self, partition, kind=None, *, keys=None, model=None) -> int:
        if keys is not None and kind is None:
            raise ValueError("deleting by keys needs the kind")
        gone = [k for k in self._rows if k[1] == partition and _allowed(k[2], None if kind is None else {kind})
                and _allowed(k[3], None if keys is None else set(keys)) and _allowed(k[0], None if model is None else {model})]
        return sum(len(self._rows.pop(k)) for k in gone)

    def delete_outdated(self, partition, kind, items, *, besides, sure) -> int:
        gone = [k for k, rows in self._rows.items() if k[0] != besides.id and k[1:3] == (partition, kind) and k[3] in items
                and not all(items[k[3]].has(row.version, row.text) for row in rows)]
        return sum(len(self._rows.pop(k)) for k in gone) if gone and sure() else 0

    def search(self, partition, spec: ModelSpec, vector, *, kinds=None, scopes=None, parents=None, top_k=50, keys=None):
        query = _unit(vector)
        if not any(query):
            return []
        hits = []
        for (model, owner, kind, key), rows in self._rows.items():
            if (model != spec.id or owner != partition or not _allowed(kind, kinds)
                    or not _allowed(key, keys)):
                continue
            for row in rows:
                if _allowed(row.scope, scopes) and _allowed(row.parent, parents):
                    cosine = sum(a * b for a, b in zip(query, _unit(row.vector)))
                    hits.append(VectorHit(ChunkRef(partition, kind, key, row.n), cosine, row.scope, row.parent,
                                          dict(row.meta)))
        hits.sort(key=nearness)
        return hits[:top_k]

    def texts(self, partition, refs, spec: ModelSpec) -> dict[ChunkRef, str]:
        found = {}
        for ref in refs:
            for row in self._rows.get((spec.id, *ref.item), ()) if ref.partition == partition else ():
                if row.n == ref.n and row.text:
                    found[ref] = row.text
        return found

    def count(self, partition, spec: ModelSpec, kind=None) -> int:
        return sum(len(r) for (m, p, k, _), r in self._rows.items()
                   if m == spec.id and p == partition and _allowed(k, None if kind is None else {kind}))

    def versions(self, partition, spec: ModelSpec, kind, keys) -> dict[str, Optional[int]]:
        held = {key: self._rows.get((spec.id, partition, kind, key)) for key in keys}
        return {key: rows[0].version for key, rows in held.items() if rows}

    def holds(self, partition, spec: ModelSpec, kind, key, made_from, chunks) -> bool:
        rows = self._rows.get((spec.id, partition, kind, key), ())
        return bool(made_from) and len(rows) == chunks and all(row.made_from == made_from for row in rows)

    def keys(self, partition, kind, *, parent=None) -> dict[str, Optional[str]]:
        return {key: rows[0].parent for (_, p, k, key), rows in self._rows.items()
                if p == partition and k == kind and (parent is None or rows[0].parent == parent)}

    def models(self, partition, *, kinds=None, besides=()) -> list[str]:
        return sorted({m for m, p, k, _ in self._rows if p == partition and _allowed(k, kinds)
                       and m not in {spec.id for spec in besides}})

    def describe(self, kind, spec: ModelSpec, *, partition: Optional[str] = None) -> Optional[CollectionInfo]:
        return self._collections.get((kind, spec.id))


class MemoryRecords:
    """Items as documents. `hidden` items exist but are dropped from results (archived, another owner's)."""

    def __init__(self):
        self._docs: dict[tuple[str, str, str], Doc] = {}
        self._titles: dict[tuple[str, str, str], str] = {}
        self.hidden: set[tuple[str, str, str]] = set()

    def put(self, doc: Doc, title: Optional[str] = None) -> None:
        self._docs[(doc.partition, doc.kind, doc.key)] = doc
        if title is not None:
            self._titles[(doc.partition, doc.kind, doc.key)] = title

    def remove(self, partition, kind, key) -> None:
        self._docs.pop((partition, kind, key), None)

    def load(self, partition, kind, key, parent=None) -> Optional[Doc]:
        doc = self._docs.get((partition, kind, key))
        return doc if doc is not None and (parent is None or doc.parent == parent) else None

    def exists(self, partition, kind, key, version=None, parent=None) -> bool:
        doc = self._docs.get((partition, kind, key))
        return doc is not None and (version is None or doc.version == version)

    def hydrate(self, partitions, hits: Sequence[Hit]) -> list[Item]:
        allowed = set(partitions)
        items = []
        for hit in hits:
            item = hit.ref.item
            if hit.ref.partition not in allowed or item not in self._docs or item in self.hidden:
                continue
            items.append(Item(hit.ref.partition, hit.ref.kind, hit.ref.key, self._titles.get(item), hit.text,
                              hit.cosine, hit.match, hit.created_at, dict(hit.meta), self._docs[item].scope))
        return items


class MemoryPending:
    def __init__(self, clock=time.time):
        self._rows: dict[tuple[str, str, str], PendingItem] = {}
        self._holds: dict[str, Hold] = {}
        self._clock = clock

    def upsert(self, item: PendingItem) -> bool:
        stored = self._rows.get(item.item)
        if stored is not None and stored.version >= item.version and not (
                stored.version == item.version and stored.state == STATE_FAILED):
            return False
        self._rows[item.item] = PendingItem(item.partition, item.kind, item.key, item.version, item.mode, STATE_PENDING,
                                            item.queued_at or self._clock())
        return True

    def _oldest(self, rows, partition, limit, now) -> list[PendingItem]:
        now = self._clock() if now is None else now
        rows = [r for r in rows if r.partition == partition and r.retry_at <= now]
        return sorted(rows, key=lambda r: (r.state, r.queued_at, r.item))[:limit]

    def _due(self, mode) -> list[PendingItem]:
        return [r for r in self._rows.values() if r.mode == mode and r.state == STATE_PENDING]

    def _overdue(self, queued_before) -> list[PendingItem]:
        return [r for r in self._rows.values() if r.queued_at < queued_before and r.state != STATE_FAILED]

    def partitions_due(self, mode) -> list[str]:
        return sorted({r.partition for r in self._due(mode)})

    def due(self, mode, partition, limit, *, now=None) -> list[PendingItem]:
        return self._oldest(self._due(mode), partition, limit, now)

    def partitions_overdue(self, queued_before) -> list[str]:
        return sorted({r.partition for r in self._overdue(queued_before)})

    def overdue(self, queued_before, partition, limit, *, now=None) -> list[PendingItem]:
        return self._oldest(self._overdue(queued_before), partition, limit, now)

    def mark_submitted(self, items, job_id) -> int:
        moved = 0
        for item in items:
            stored = self._rows.get(item.item)
            if stored is not None and stored.version == item.version and stored.state == STATE_PENDING:
                self._rows[item.item] = replace(stored, state=STATE_SUBMITTED, job_id=job_id)
                moved += 1
        return moved

    def by_job(self, job_id, partition) -> list[PendingItem]:
        return sorted((r for r in self._rows.values() if r.job_id == job_id and r.partition == partition),
                      key=lambda r: r.item)

    def release(self, job_id, partition) -> int:
        rows = self.by_job(job_id, partition)
        for stored in rows:
            self._rows[stored.item] = replace(stored, state=STATE_PENDING, job_id=None)
        return len(rows)

    def put_back(self, row: PendingItem, *, attempts, retry_at, mode=None, state=STATE_PENDING) -> bool:
        stored = self._rows.get(row.item)
        if stored is None or stored.state == STATE_FAILED or (
                (stored.version, stored.job_id, stored.attempts) != (row.version, row.job_id, row.attempts)):
            return False
        self._rows[row.item] = replace(stored, state=state, job_id=None, attempts=attempts, retry_at=retry_at,
                                       mode=mode or stored.mode)
        return True

    def close(self, partition, kind, key, version) -> bool:
        stored = self._rows.get((partition, kind, key))
        if stored is None or stored.version != version:
            return False
        del self._rows[(partition, kind, key)]
        return True

    def settle(self, row: PendingItem) -> bool:
        stored = self._rows.get(row.item)
        if stored is None or (stored.version, stored.queued_at) != (row.version, row.queued_at):
            return False
        del self._rows[row.item]
        return True

    def cancel(self, partition, kind, key) -> bool:
        return self._rows.pop((partition, kind, key), None) is not None

    def cancel_partition(self, partition, kind=None) -> int:
        if kind is None:
            self._holds.pop(partition, None)
        gone = [k for k in self._rows if k[0] == partition and kind in (None, k[1])]
        for key in gone:
            del self._rows[key]
        return len(gone)

    def get(self, partition, kind, key) -> Optional[PendingItem]:
        return self._rows.get((partition, kind, key))

    def of_kind(self, partition, kind) -> list[PendingItem]:
        return [row for row in self._rows.values() if (row.partition, row.kind) == (partition, kind)]

    def counts(self, most=None) -> dict[tuple[str, str], int]:
        rows = Counter((row.mode, row.state) for row in self._rows.values())
        return {name: count if most is None else min(count, most) for name, count in rows.items()}

    def hold(self, partition, hold: Optional[Hold]) -> None:
        self._holds.pop(partition, None)
        if hold is not None:
            self._holds[partition] = hold

    def held(self, partition) -> Optional[Hold]:
        return self._holds.get(partition)


class MemoryJobs:
    def __init__(self):
        self._jobs: dict[tuple[str, str], JobRow] = {}

    def put(self, row: JobRow) -> None:
        self._jobs[(row.partition, row.job.job_id)] = row

    def change(self, row: JobRow, new: JobRow) -> bool:
        stored = self.get(row.job.job_id, row.partition)
        if stored is None or (stored.phase, stored.tries) != (row.phase, row.tries):
            return False
        self.put(new)
        return True

    def get(self, job_id, partition) -> Optional[JobRow]:
        return self._jobs.get((partition, job_id))

    def of_partition(self, partition) -> list[JobRow]:
        return sorted((row for row in self._jobs.values() if row.partition == partition),
                      key=lambda row: (row.job.submitted_at, row.job.job_id))

    def partitions(self) -> list[str]:
        return sorted({partition for partition, _ in self._jobs})

    def finish(self, job_id, partition) -> bool:
        return self._jobs.pop((partition, job_id), None) is not None


def hash_vector(text: str, dims: int) -> list[float]:
    vector = [0.0] * dims
    for token in search_terms.tokens(text):
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        vector[int.from_bytes(digest[:4], "big") % dims] += 1.0
    return _unit(vector)


def _runs(count: int, groups: Optional[Sequence[int]]) -> list[int]:
    runs = [1] * count if groups is None else list(groups)
    if sum(runs) != count or any(size < 1 for size in runs):
        raise ValueError("groups are the lengths of the documents the texts belong to")
    return runs


def _prefixed(texts: Sequence[str], spec: ModelSpec, input_type: str = INPUT_DOCUMENT) -> list[str]:
    prefix = (spec.query_prefix if input_type == INPUT_QUERY else spec.document_prefix) or ""
    return [prefix + text for text in texts]


def hash_vectors(texts: Sequence[str], spec: ModelSpec, groups: Optional[Sequence[int]] = None) -> list[list[float]]:
    own = [hash_vector(text, spec.dims) for text in texts]
    runs = _runs(len(texts), groups)
    if not spec.contextual:
        return own
    out, start = [], 0
    for size in runs:
        context = hash_vector(" ".join(texts[start:start + size]), spec.dims)
        out += [_unit([a + 0.5 * b for a, b in zip(vector, context)]) for vector in own[start:start + size]]
        start += size
    return out


class HashBatch:
    """A batch endpoint in memory: a job completes when `complete(job_id)` is
    called; `fail` and `expire` end it otherwise."""

    limits = BatchLimits(max_inputs=1000, max_bytes=1_000_000, completion_window_hours=12.0)

    def __init__(self, *, clock=time.time):
        self._clock = clock
        self._jobs: dict[str, dict] = {}
        self.submitted: list[BatchJob] = []
        self.cancelled: list[str] = []
        self.discarded: list[str] = []

    def submit(self, inputs: Sequence[BatchInput], *, spec: ModelSpec, key, job_id: str) -> BatchJob:
        job = BatchJob("hash", job_id, spec.id, self._clock(), len(inputs), {"batch_id": f"batch-{len(self._jobs) + 1}"})
        self._jobs[job.job_id] = {"inputs": list(inputs), "spec": spec, "state": BatchState.QUEUED}
        self.submitted.append(job)
        return job

    def complete(self, job_id: str) -> None:
        self._jobs[job_id]["state"] = BatchState.COMPLETED

    def fail(self, job_id: str) -> None:
        self._jobs[job_id]["state"] = BatchState.FAILED

    def expire(self, job_id: str) -> None:
        self._jobs[job_id]["state"] = BatchState.EXPIRED

    def status(self, job: BatchJob, *, key) -> BatchState:
        return self._jobs[job.job_id]["state"]

    def results(self, job: BatchJob, *, key) -> Iterator[BatchResult]:
        stored = self._jobs[job.job_id]
        spec: ModelSpec = stored["spec"]
        for group, run in itertools.groupby(enumerate(stored["inputs"]), key=lambda e: e[1].group or e[0]):
            items = [item for _, item in run]
            vectors = hash_vectors(_prefixed([item.text for item in items], spec), spec, [len(items)])
            for index, (item, vector) in enumerate(zip(items, vectors)):
                tokens = len(search_terms.tokens(item.text))
                if spec.contextual and item.group is not None:
                    yield BatchResult(item.group, vector, None, tokens, index)
                else:
                    yield BatchResult(item.custom_id, vector, None, tokens)

    def cancel(self, job: BatchJob, *, key) -> None:
        self.cancelled.append(job.job_id)
        self._jobs[job.job_id]["state"] = BatchState.FAILED

    def discard(self, job: BatchJob, *, key) -> bool:
        if job.job_id not in self._jobs:
            return not job.answered
        self.discarded.append(job.job_id)
        held = self._jobs[job.job_id]
        held["inputs"] = []
        if not held["state"].terminal:
            held["state"] = BatchState.FAILED
        return True


class HashVendor:
    name = "hash"

    def __init__(self, *, batch: Optional[HashBatch] = None, online: bool = True):
        self.batch = batch
        self.online = online
        self.calls: list[tuple[int, str]] = []

    def embed(self, texts, *, spec: ModelSpec, key, input_type=INPUT_DOCUMENT, groups=None) -> EmbedResult:
        from encoding_library.core.embed.protocol import EmbedderUnavailable

        if not self.online:
            raise EmbedderUnavailable("offline")
        self.calls.append((len(texts), input_type))
        texts = _prefixed(texts, spec, input_type)
        return EmbedResult(hash_vectors(texts, spec, groups), sum(len(search_terms.tokens(t)) for t in texts), 1)

    def limits(self, spec: ModelSpec) -> Limits:
        return Limits(max_inputs=128)

    def available(self, spec: ModelSpec, key) -> bool:
        return self.online
