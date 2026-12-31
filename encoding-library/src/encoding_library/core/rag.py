"""The library's front door: one object a host builds from its configuration
and its adapters, with the same calls on every host.

    rag = Rag(RagConfig.from_env(), text=..., may_embed=..., vectors=..., records=..., vendors={...}, registry=...,
              pending=..., jobs=...)
    rag.register_kind("conversation", group_key="conversation_key")
    rag.ingest(doc, target=EmbedTarget("voyage/voyage-4-large", key))
    rag.search([partition], "query", kinds=["conversation"], targets={partition: target})

The library lists no kinds and no models of its own: the host registers the
kinds, the registry describes the models, and the host passes each
partition's EmbedTarget per call.
"""
import time
from dataclasses import dataclass
from typing import Callable, Collection, Mapping, Optional, Sequence

from encoding_library.core.config import MODES, RagConfig
from encoding_library.core.embed.protocol import INPUT_QUERY, EmbeddingError, Vendor
from encoding_library.core.index.text import TextIndex
from encoding_library.core.index.vectors import VectorIndex
from encoding_library.core.net.time_limit import time_limit
from encoding_library.core.pipeline.progress import Progress
from encoding_library.core.pipeline.stores import JobStore, PendingStore
from encoding_library.core.records import RecordStore
from encoding_library.core.registry import ChunkParams, ModelRegistry, ModelSpec, StaticRegistry, UnknownModel
from encoding_library.core.search.policy import Policy, search_policy
from encoding_library.core.types import Chunk, Doc, EmbedTarget, SearchResult

TargetResolver = Callable[[str], Optional[EmbedTarget]]
# (partition, spec, tokens, calls, input type) of an embed the vendor answered; tokens is None when it gave no count.
# A sink with a parameter `mode` is told by it whether a batch job (core.config.MODE_BATCH) or a normal call (MODE_SYNC)
# is paid for.
UsageSink = Callable[..., None]
# Whether a partition's items of a kind may be sent to an embedding vendor and stored as vectors.
Consent = Callable[[str, str], bool]


def embed_everything(partition: str, kind: str) -> bool:
    """The Consent of a host whose customers have no say in what is embedded."""
    return True


def _together(target: Optional[EmbedTarget], targets: Sequence[EmbedTarget]) -> list[EmbedTarget]:
    return [one for one in (target, *targets) if one is not None]


class UnknownKind(KeyError):
    pass


@dataclass(frozen=True)
class KindSpec:
    """A document type the host indexes. `group_key` names the field a vector
    store keeps the item key under (existing cloud collections: conversation_key,
    memory_key, ...); `mode` overrides the configured sync/batch mode."""
    name: str
    group_key: Optional[str] = None
    mode: Optional[str] = None


class Rag:
    def __init__(self, config: RagConfig, *, text: TextIndex, may_embed: Consent, vectors: Optional[VectorIndex] = None,
                 records: Optional[RecordStore] = None, vendors: Optional[Mapping[str, Vendor]] = None,
                 registry: Optional[ModelRegistry] = None, pending: Optional[PendingStore] = None,
                 jobs: Optional[JobStore] = None,
                 chunker: Optional[Callable[[str, ChunkParams], list[Chunk]]] = None,
                 on_usage: Optional[UsageSink] = None):
        if not callable(may_embed):
            raise TypeError("may_embed is a function of (partition, kind); embed_everything allows everything")
        self.config = config
        self.text = text
        self.vectors = vectors
        self.records = records
        self.vendors: dict[str, Vendor] = dict(vendors or {})
        self.registry: ModelRegistry = registry if registry is not None else StaticRegistry()
        self.pending = pending
        self.jobs = jobs
        self._chunker = chunker
        self.on_usage = on_usage
        # Asked once a (partition, kind) in each call that embeds or stores vectors.
        # Only True is a yes: False closes the item's queue row, an error or any other answer leaves it waiting.
        self.may_embed = may_embed
        # Models this process sends no more batch jobs for: the results of one could not be read, by a cause
        # that would meet every other. Their items are embedded with normal calls.
        self.batches_off: set[str] = set()
        # Vectors of items whose embedding was cut short.
        self.progress = Progress(config.progress_chunks)
        self._kinds: dict[str, KindSpec] = {}

    def chunk(self, text: str, params: Optional[ChunkParams] = None) -> list[Chunk]:
        """The text cut by the one chunker (core.chunk.recursive)."""
        params = params or ChunkParams()
        if self._chunker is not None:
            return self._chunker(text, params)
        from encoding_library.core.chunk import recursive

        return recursive.chunk(text, params, cache_dir=self.config.tiktoken_cache_dir)

    # --- kinds ---------------------------------------------------------------
    def register_kind(self, name: str, *, group_key: Optional[str] = None, mode: Optional[str] = None) -> KindSpec:
        if not name or not isinstance(name, str):
            raise ValueError("a kind needs a name")
        if mode is not None and mode not in MODES:
            raise ValueError(f"{name}: mode is one of {', '.join(MODES)}")
        spec = KindSpec(name=name, group_key=group_key, mode=mode)
        self._kinds[name] = spec
        return spec

    def kind(self, name: str) -> KindSpec:
        try:
            return self._kinds[name]
        except KeyError:
            raise UnknownKind(name) from None

    def kinds(self) -> list[str]:
        return list(self._kinds)

    def mode_for(self, kind: str) -> str:
        return self.kind(kind).mode or self.config.mode_for(kind)

    def validate(self) -> None:
        """Raises when the configuration names a kind the host never registered."""
        unknown = sorted(set(self.config.type_modes) - set(self._kinds))
        if unknown:
            raise UnknownKind(f"RAG_TYPE_MODES names unregistered kinds: {', '.join(unknown)}")

    # --- models --------------------------------------------------------------
    def spec(self, model_id: str) -> ModelSpec:
        return self.registry.spec(model_id)

    def vendor(self, spec: ModelSpec) -> Vendor:
        try:
            return self.vendors[spec.vendor]
        except KeyError:
            raise UnknownModel(f"no vendor adapter for {spec.vendor}") from None

    def can_embed(self, target: Optional[EmbedTarget]) -> bool:
        if target is None or self.vectors is None:
            return False
        try:
            spec = self.spec(target.model_id)
            return self.vendor(spec).available(spec, target.key)
        except (UnknownModel, EmbeddingError):
            return False

    def embed_query(self, partition: str, target: EmbedTarget, text: str) -> list[float]:
        """The query's vector; `on_usage` counts it for the partition whose key pays."""
        from encoding_library.core.pipeline.batch import report_answered, report_usage

        spec = self.spec(target.model_id)
        try:
            result = self.vendor(spec).embed([text], spec=spec, key=target.key, input_type=INPUT_QUERY)
        except Exception as e:
            report_answered(self, partition, spec, e, INPUT_QUERY)
            raise
        report_usage(self, partition, spec, result.tokens, result.calls, INPUT_QUERY)
        return list(result.vectors[0])

    # --- writes --------------------------------------------------------------
    def ingest(self, doc: Doc, *, target: Optional[EmbedTarget] = None, mode: Optional[str] = None,
               targets: Optional[Callable[[str], Optional[EmbedTarget]]] = None, saved_at: Optional[float] = None,
               looked_at: bool = False, now: Optional[float] = None):
        """Indexes an item. `saved_at` is when the customer saved it, in epoch
        seconds, where the host's event says so: the text index's lag is
        measured from it. `targets`, as `sweep` takes it, lets a save that
        embeds the item itself see that the customer has changed the model
        meanwhile; without it `queue_missing` is called again after such saves.
        `looked_at`: nobody has saved the item now, so with the target's
        `older_stay` it keeps the vectors it has. ingest.OlderUnknown when
        the store cannot say which those are: call it again."""
        from encoding_library.core.pipeline import ingest

        return ingest.ingest(self, doc, target=target, mode=mode, targets=targets, saved_at=saved_at, looked_at=looked_at,
                             now=now)

    def delete(self, partition: str, kind: str, key: str):
        from encoding_library.core.pipeline import ingest

        return ingest.delete(self, partition, kind, key)

    def delete_parent(self, partition: str, kind: str, parent: str):
        """Removes every item of a kind that lies under `parent`: a
        conversation's exchanges, by the conversation id."""
        from encoding_library.core.pipeline import ingest

        return ingest.delete_parent(self, partition, kind, parent)

    def delete_partition(self, partition: str, *, target: Optional[EmbedTarget] = None, targets: Sequence[EmbedTarget] = (),
                         now: Optional[float] = None):
        """Removes everything of a partition, whenever it was saved. For what
        it left: `end_jobs` while the report has `undiscarded` jobs, and
        `remove_leftovers`. `target` and `targets`: as in `end_jobs`."""
        from encoding_library.core.pipeline import ingest

        return ingest.delete_partition(self, partition, targets=_together(target, targets), now=now)

    def delete_vectors(self, partition: str, kind: str):
        """Removes the partition's vectors of a kind, of every model, and its
        queue rows; the text index keeps the items."""
        from encoding_library.core.pipeline import ingest

        return ingest.delete_vectors(self, partition, kind)

    # The second pass of a deletion, for when no process that was writing at the time of the first can still run.
    # What was saved again since then stays.
    def remove_leftovers(self, partition: str, kind: str, *, key: Optional[str] = None, parent: Optional[str] = None,
                         target: Optional[EmbedTarget] = None,
                         targets: Optional[Callable[[str], Optional[EmbedTarget]]] = None, after: Optional[str] = None,
                         limit: int = 500, now: Optional[float] = None):
        """After `delete` (with `key`, and `parent` for the item's own),
        `delete_parent` (with `parent`) or `delete_partition` (for each kind),
        a page at a time: call it with `after` = the last report's `next`
        until that is None. `target` and `targets`: as in `ingest`."""
        from encoding_library.core.pipeline import leftovers

        return leftovers.remove_leftovers(self, partition, kind, key=key, parent=parent, target=target, targets=targets,
                                          after=after, limit=limit, now=now)

    def remove_leftover_vectors(self, partition: str, kind: str, *, target: Optional[EmbedTarget] = None,
                                now: Optional[float] = None):
        """After `delete_vectors`. Asks `may_embed` again, and keeps the vectors when it allows them now."""
        from encoding_library.core.pipeline import leftovers

        return leftovers.remove_leftover_vectors(self, partition, kind, target=target, now=now)

    def end_jobs(self, partition: str, *, target: Optional[EmbedTarget] = None, targets: Sequence[EmbedTarget] = (),
                 now: Optional[float] = None):
        """After `delete_partition`: has the vendors delete the batch jobs no
        item waits for. To be repeated while the report has more `undiscarded`
        ones than `no_key` ones.

        The customer's present `target`, or `targets` with those of earlier
        vendors and accounts too: each job is deleted with a key of its own vendor."""
        from encoding_library.core.pipeline import leftovers

        return leftovers.end_jobs(self, partition, _together(target, targets), now)

    def queue_missing(self, partition: str, kind: str, target: EmbedTarget, *, after: Optional[str] = None,
                      limit: int = 500, mode: Optional[str] = None, now: Optional[float] = None):
        """Queues the items of a kind that the text index holds and that have
        no vectors of the target's model, a page at a time: call it with
        `after` = the last report's `next` until that is None."""
        from encoding_library.core.pipeline import ingest

        return ingest.queue_missing(self, partition, kind, target, after=after, limit=limit, mode=mode, now=now)

    def until(self, deadline: float, *, now: Optional[float] = None):
        """For a `with` block: what is asked of a vendor in it ends by
        `deadline`, in epoch seconds. An item whose vectors do not come by then
        waits in the queue, as when the vendor is away."""
        from encoding_library.core.pipeline import batch

        return time_limit(batch.left_until(deadline, time.time() if now is None else now))

    # `deadline`, in epoch seconds like `now`, ends what these three ask of a vendor. What was brought by then is
    # stored after it: leave time for that before the host's own limit.
    def embed_pending(self, *, targets: TargetResolver, limit: Optional[int] = None, mode: Optional[str] = None,
                      now: Optional[float] = None, deadline: Optional[float] = None):
        from encoding_library.core.pipeline import batch

        return batch.embed_pending(self, targets=targets, limit=limit, mode=mode, now=now, deadline=deadline)

    def sweep(self, *, targets: TargetResolver, now: Optional[float] = None, deadline: Optional[float] = None):
        from encoding_library.core.pipeline import batch

        return batch.sweep(self, targets=targets, now=now, deadline=deadline)

    def poll(self, *, targets: TargetResolver, former_targets: Optional[Callable[[str], Sequence[EmbedTarget]]] = None,
             now: Optional[float] = None, deadline: Optional[float] = None):
        """`former_targets`: a partition's targets of earlier vendors and
        accounts, as `end_jobs` takes them. Only the jobs they were sent with
        are ended with them, and nothing is embedded."""
        from encoding_library.core.pipeline import batch

        return batch.poll(self, targets=targets, former_targets=former_targets, now=now, deadline=deadline)

    # --- reads ---------------------------------------------------------------
    def search(self, partitions: Sequence[str], query: str, *, kinds: Optional[Sequence[str]] = None,
               scopes: Optional[Sequence[str]] = None, parents: Optional[Sequence[str]] = None, top_n: int = 20,
               policy: Optional[Policy] = None, targets: Optional[Mapping[str, EmbedTarget]] = None,
               grants: Optional[Mapping[str, Collection[tuple[str, str]]]] = None,
               earlier: Optional[Callable[[str, ModelSpec], Optional[EmbedTarget]]] = None,
               embedded: Optional[Mapping[str, Sequence[float]]] = None, searcher: Optional[str] = None) -> SearchResult:
        """See core.search.hybrid."""
        from encoding_library.core.search import hybrid

        return hybrid.hybrid(self, partitions, query, kinds=kinds, scopes=scopes, parents=parents, top_n=top_n,
                             policy=policy or search_policy(self.config), targets=targets or {}, grants=grants,
                             earlier=earlier, embedded=embedded, searcher=searcher)
