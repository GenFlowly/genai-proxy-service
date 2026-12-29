"""The one search: the words of the query and its meaning, each ranked on its
own, fused by reciprocal rank.

The keyword leg asks the text index for the query's terms. The vector leg
embeds the query once per vector space the partitions are searched in, asks the
vector store in each model, and drops every hit under the cosine floor before the two are
fused: the floor judges a similarity, never a fused score. A keyword hit that
holds fewer than the policy's `min_terms` stays only when the vector leg found
it too. A policy that asks for any word of the query, not for all, asks for
the telling ones only (terms.telling_terms): every English text holds "the".
Where nothing could be searched by meaning, a query of fewer words than
`min_terms` asks for the ones it has. Of a very long query the start is read:
`query_max_chars` characters of it, and `query_max_words` words for the
keyword leg.

The text index is the truth about a chunk it holds: a vector hit's text, scope
and parent are read from it, and a hit outside the filters is dropped. A hit
whose chunk it does not hold is one of two things, and the item's chunk 0 says
which, since every item in the index has one:

* the item is there, the chunk is not: a leftover of an edit. Dropped.
* the item is not there at all: an item from before the text index, whose
  vectors are all there is of it. Kept, and found by meaning only. Its vectors
  may outlive it, so it is worth what the record store says: without one it is
  dropped, and `hydrate` drops what is deleted, archived or not the
  partition's. Its scope is its record's (Item.scope); its parent is the one
  its vector row records, and it is dropped where a parent is asked for and
  none is recorded. Its text is read from the vector store, for the results
  shown and no others (VectorIndex.texts).

Only then is a vector space's list cut to `candidates`: a store that does not record a scope
or a parent leaves that filter out (VectorIndex.search), and the hits wanted
may be behind others. The record store is asked about older items before the
cut only when the cut, or a second search, depends on the answer; otherwise the
one `hydrate` of the results says it.

When fewer than `candidates` are left and such a store had more to give, it is
asked once more, for WIDER_TIMES as many, with the vector already made. What
still limits it is that second answer: a wanted chunk behind more nearer ones
than the store gives then is not found by meaning (ZillizVectors gives 4 times
what it is asked for, so 4,000 of each partition and kind at the default
`candidates`), and nothing under the floor is looked for.

A store that applies every filter is asked once more for one reason only: its
answer was full, the record store refused older items in it, and fewer hits
than the results asked for are left. Vectors of conversations archived and
notes deleted before a delete removed them are still in customers' stores, and
would hide what is behind them.

A partition is searched whole when it is the searcher's own. Of a partition in
`grants` only the granted items exist: the stores are asked for their keys and
every hit is checked again here, so an item shared with the searcher is found
and nothing beside it is.

The query goes to an embedding vendor with the searcher's own key and no
other: `targets` names the searcher's partitions, and a search that is given
the target of a partition it only has grants in is refused (ValueError). The
granting partitions are asked in the searcher's models.

An account that moved to another model has vectors of the earlier one until its
items are embedded again. With `earlier` every model that a partition has
vectors of is searched: with the query's vector where the two share a space
(ModelSpec.space), else embedded once more in that model, under that model's
floor. Where the searcher has no key for it, or without `earlier`, those items
are found by their words only; rag_search_models_skipped_total counts it.

The vector leg never fails a search. A partition with no target, a model that
cannot embed now, a vendor or vector-store error: those partitions are
answered by words, and `mode` says what the answer was made from. What fails
in a granting partition takes nothing from the searcher's own. Every error of
a vendor or of the vector store sets `part_failed` (SearchResult), whatever
was found without it. An error of the text index or of the record store is
raised: what a searcher may see is not known without them.
"""
import logging
from collections import deque
from dataclasses import dataclass, replace
from typing import Callable, Collection, Hashable, Mapping, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.config import POLICY_RECALL
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.registry import LOCAL_VENDOR, ModelSpec, UnknownModel, split_model_id
from encoding_library.core.search import terms as search_terms
from encoding_library.core.search.fusion import reciprocal_rank_fusion
from encoding_library.core.search.policy import GRANULARITY_CHUNK, GRANULARITY_PARENT, Policy, search_policy
from encoding_library.core.types import (
    MODE_HYBRID, MODE_KEYWORD_ONLY, MODE_SEMANTIC_ONLY, ChunkRef, EmbedTarget, Hit, Item, SearchResult, StoredChunk,
    TextHit, VectorHit,
)

logger = logging.getLogger(__name__)

LEG_KEYWORD = "keyword"
LEG_VECTOR = "vector"
LEG_TOTAL = "total"
# rag_adapter_errors_total{adapter, operation, code}: the label set metrics.adapter_call gives it.
ADAPTER = "search"
WIDER = "vector_search_wider"
TEXTS = "vector_texts"
KEY_MISSING = "key_missing"  # EmbeddingError.code
# How many times `candidates` the second search of a store that left a filter out asks for.
WIDER_TIMES = 20


# partition -> the (kind, key) of the items the searcher may see there.
Grants = Mapping[str, Collection[tuple[str, str]]]
# (a partition of the searcher's own, a model it still has vectors of) -> what the query is embedded with in that model,
# None when there is no key for it.
EarlierTargets = Callable[[str, ModelSpec], Optional[EmbedTarget]]
NO_KEY, NOT_INSTALLED, UNKNOWN_MODEL = "no_key", "not_installed", "unknown_model"


def _allowed(value, wanted) -> bool:
    return wanted is None or value in wanted


@dataclass(frozen=True)
class _Reach:
    """What one search may return."""
    own: tuple[str, ...]
    granted: Mapping[str, frozenset]
    kinds: Optional[Sequence[str]]
    scopes: Optional[Sequence[str]]
    parents: Optional[Sequence[str]]

    @classmethod
    def of(cls, partitions: Sequence[str], grants: Optional[Grants], kinds, scopes, parents) -> "_Reach":
        own = tuple(dict.fromkeys(partitions or ()))
        granted = {}
        for partition, items in (grants or {}).items():
            wanted = frozenset((kind, key) for kind, key in items if _allowed(kind, kinds))
            if wanted and partition not in own:
                granted[partition] = wanted
        return cls(own, granted, kinds, scopes, parents)

    @property
    def partitions(self) -> list[str]:
        return [*self.own, *self.granted]

    def sees(self, ref: ChunkRef) -> bool:
        return ref.partition in self.own or (ref.kind, ref.key) in self.granted.get(ref.partition, ())

    def holds(self, chunk: StoredChunk) -> bool:
        return (self.sees(chunk.ref) and _allowed(chunk.ref.kind, self.kinds) and _allowed(chunk.scope, self.scopes)
                and _allowed(chunk.parent, self.parents))

    def shows(self, item: Optional[Item]) -> bool:
        """Whether an older item, as the record store gave it, is within the filters."""
        return item is not None and _allowed(item.scope, self.scopes)

    def asks(self, members: Optional[Collection[str]] = None) -> list[tuple[list[str], dict]]:
        """(partitions, filters) of the calls that cover the reach, or the part of it in `members`."""
        filters = {"scopes": self.scopes, "parents": self.parents}
        calls = []
        own = [p for p in self.own if members is None or p in members]
        if own:
            calls.append((own, {"kinds": self.kinds, **filters}))
        granted = [p for p in self.granted if members is None or p in members]
        if granted:
            items = set().union(*(self.granted[p] for p in granted))
            calls.append((granted, {"kinds": sorted({kind for kind, _ in items}), **filters,
                                    "keys": sorted({key for _, key in items})}))
        return calls


@dataclass(frozen=True)
class _Ask:
    """One search of the vector store: what it was asked, and its hits within
    the reach at or over the floor. `cut_short`: the (partition, kind) whose
    hits left out a filter, are as many as were asked for and are all at or
    over the floor, so that there may be more behind them. `full`: the same of
    all its hits, whatever filters were applied."""
    spec: ModelSpec
    vector: Sequence[float]
    floor: float
    partitions: Sequence[str]
    filters: Mapping[str, object]
    hits: Sequence[VectorHit]
    cut_short: frozenset
    full: bool


def _unrecorded(hit: VectorHit, reach: _Reach) -> bool:
    """Whether the store left a filter out for this hit: it then says None in
    the field, which no filter it applied would have let through."""
    return (reach.scopes is not None and hit.scope is None) or (reach.parents is not None and hit.parent is None)


def _over(hit: VectorHit, floor: float) -> bool:
    return isinstance(hit.cosine, (int, float)) and hit.cosine >= floor


def _ask(rag, spec: ModelSpec, vector: Sequence[float], partitions: Sequence[str], filters: Mapping[str, object],
         floor: float, reach: _Reach, policy: Policy) -> tuple[_Ask, int]:
    """(the search and its hits, how many of them were under the floor)"""
    size = rag.config.candidates
    found = [hit for hit in rag.vectors.search(partitions, spec, vector, top_k=size, **filters)
             if hit.ref.partition in partitions and reach.sees(hit.ref)]
    if policy.name == POLICY_RECALL:
        # Before the floor: the distribution the floor is tuned on.
        for hit in found:
            if isinstance(hit.cosine, (int, float)):
                metrics.observe(metrics.RECALL_SCORE, float(hit.cosine), model=spec.name)
    left_out: dict[tuple[str, str], list[VectorHit]] = {}
    for hit in found:
        if _unrecorded(hit, reach):
            left_out.setdefault((hit.ref.partition, hit.ref.kind), []).append(hit)
    cut_short = frozenset(of for of, hits in left_out.items()
                          if len(hits) >= size and all(_over(hit, floor) for hit in hits))
    kept = [hit for hit in found if _over(hit, floor)]
    full = len(found) >= size and len(kept) == len(found)
    return _Ask(spec, vector, floor, partitions, filters, kept, cut_short, full), len(found) - len(kept)


def _worth_widening(ask: _Ask, reach: _Reach, sieve: "_Sieve") -> set[tuple[str, str]]:
    """The (partition, kind) of a cut-short search that may hold more. One
    whose items say nothing in the filtered field in our own records either (a
    note has no scope) has none to find, however many are read."""
    said: dict[tuple[str, str], list[bool]] = {}
    for hit in ask.hits:
        says = sieve.says_the_filtered_fields(hit)
        if says is not None:
            said.setdefault((hit.ref.partition, hit.ref.kind), []).append(says)
    return {of for of in ask.cut_short if any(said.get(of, (True,)))}


class _Failures:
    """The parts of one search that failed. A missing key is none."""

    def __init__(self):
        self.any = False

    def add(self, operation: str, error: Exception) -> None:
        code = error.code if isinstance(error, EmbeddingError) else type(error).__name__
        logger.warning("search.vector_leg_failed operation=%s code=%s", operation, code)
        metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation=operation, code=code)
        if code != KEY_MISSING:
            self.any = True


def _wider(rag, ask: _Ask, more_of: Collection[tuple[str, str]], reach: _Reach, failures: _Failures) -> list[VectorHit]:
    """The hits of the search asked again for WIDER_TIMES as many, in the
    partitions and kinds of `more_of`, or as it was asked without any. The
    search stands without them when the store fails."""
    partitions, filters = ask.partitions, ask.filters
    if more_of:
        partitions = sorted({partition for partition, _ in more_of})
        filters = {**ask.filters, "kinds": sorted({kind for _, kind in more_of})}
    try:
        found = rag.vectors.search(partitions, ask.spec, ask.vector, top_k=rag.config.candidates * WIDER_TIMES, **filters)
    except Exception as e:
        failures.add(WIDER, e)
        return []
    metrics.count(metrics.ADAPTER_CALLS, adapter=ADAPTER, operation=WIDER)
    return [hit for hit in found
            if hit.ref.partition in partitions and reach.sees(hit.ref) and _over(hit, ask.floor)]


@dataclass
class _Group:
    """What is asked with one vector: the query as `target` embeds it, which
    is `payer`'s, a partition of the searcher's own. `own` and `granting` are
    the partitions asked in each model of that vector space."""
    payer: str
    target: EmbedTarget
    own: dict[str, list[str]]
    granting: dict[str, list[str]]

    def add(self, model_id: str, partition: str, *, own: bool) -> None:
        (self.own if own else self.granting).setdefault(model_id, []).append(partition)

    @property
    def models(self) -> list[str]:
        """The one it is embedded with first."""
        return list(dict.fromkeys([self.target.model_id, *self.own, *self.granting]))


def _groups(reach: _Reach, targets: Mapping[str, EmbedTarget]) -> list[_Group]:
    """One group for each model and key of the searcher's. The granting
    partitions are asked once in each model."""
    groups: dict[tuple[str, Optional[str]], _Group] = {}
    models: set[str] = set()
    for partition in reach.own or targets:
        target = targets.get(partition)
        if target is None:
            continue
        group = groups.get((target.model_id, target.key))
        if group is None:
            group = groups[(target.model_id, target.key)] = _Group(partition, target, {}, {})
            if target.model_id not in models:
                models.add(target.model_id)
                for granting in reach.granted:
                    group.add(target.model_id, granting, own=False)
        if partition in reach.own:
            group.add(target.model_id, partition, own=True)
    return [group for group in groups.values() if group.own or group.granting]


def _in_space(rag, groups: Sequence[_Group], spec: ModelSpec) -> Optional[_Group]:
    for group in groups:
        try:
            if rag.spec(group.target.model_id).space == spec.space:
                return group
        except UnknownModel:
            continue
    return None


def _with_earlier(rag, groups: list[_Group], reach: _Reach, targets: Mapping[str, EmbedTarget],
                  earlier: EarlierTargets, failures: _Failures) -> list[_Group]:
    """The groups with every other model the partitions still have vectors of.
    One whose space a group of the same payer already asks is asked with that
    vector; for another the query is embedded once more, with the key `earlier`
    has for it. Without one its items are found by words only, and so are
    those of a local model that is not installed any more."""
    groups = list(groups)
    if not groups:
        return groups
    searcher = groups[0].payer
    asked = [group.target.model_id for group in groups]
    for partition in reach.partitions:
        own = partition in reach.own
        if own and partition not in targets:
            continue
        payer = partition if own else searcher
        try:
            found = rag.vectors.models(partition, kinds=reach.kinds, besides=[targets[partition].model_id] if own else asked)
        except Exception as e:
            failures.add("vector_models", e)
            continue
        for model_id in found:
            try:
                spec = rag.spec(model_id)
                group = _in_space(rag, [group for group in groups if not own or group.payer == payer
                                        or partition in group.own.get(group.target.model_id, ())], spec)
                if group is None:
                    target = earlier(payer, spec)
                    if target is None:
                        metrics.count(metrics.SEARCH_MODELS_SKIPPED, model=spec.id, code=NO_KEY)
                        continue
                    group = _Group(payer, target, {}, {})
                    groups.append(group)
                group.add(model_id, partition, own=own)
            except UnknownModel:
                # Without its name, which is whatever the store was told.
                gone = _is_local(model_id)
                metrics.count(metrics.SEARCH_MODELS_SKIPPED, model="", code=NOT_INSTALLED if gone else UNKNOWN_MODEL)
                failures.any = failures.any or not gone
            except Exception as e:
                failures.add("earlier_target", e)
    return groups


def _is_local(model_id: str) -> bool:
    try:
        return split_model_id(model_id)[0] == LOCAL_VENDOR
    except UnknownModel:
        return False


def _own_targets(partitions: Sequence[str], grants: Optional[Grants], targets: Optional[Mapping[str, EmbedTarget]],
                 searcher: Optional[str]) -> dict[str, EmbedTarget]:
    """The targets, which are the searcher's own or refused: those of the
    partitions searched whole, or, where only granted items are searched, the
    one of the partition that searches."""
    given = {partition: target for partition, target in (targets or {}).items() if target is not None}
    if searcher is not None:
        strange = set(given) - {searcher, *partitions}
    elif partitions:
        strange = set(given) - set(partitions)
    else:
        strange = set(given) if len(given) > 1 else set(given) & set(grants or ())
    if strange:
        raise ValueError("targets holds the searcher's own partitions only: a query is never embedded with another's key")
    return given


def _group_asks(rag, group: _Group, query: str, reach: _Reach, policy: Policy,
                embedded: Mapping[str, Sequence[float]], failures: _Failures) -> Optional[list[_Ask]]:
    """The searches of one group; None when it could not be searched by meaning.
    Each granting partition is asked by itself: another customer's store that
    does not answer fails its own part. So does an earlier model."""
    operation, target = "available", group.target
    asks: list[_Ask] = []
    under = 0

    def ask(model_id: str, members: Sequence[str]) -> None:
        nonlocal under
        for partitions, filters in reach.asks(members):
            asked, dropped = _ask(rag, rag.spec(model_id), vector, partitions, filters, floor, reach, policy)
            asks.append(asked)
            under += dropped

    try:
        made_with = next((model_id for model_id in group.models if model_id in embedded), None)
        if made_with is None and not rag.can_embed(target):
            return None
        operation = "embed_query"
        spec = rag.spec(made_with or target.model_id)
        vector = embedded[made_with] if made_with is not None else rag.embed_query(group.payer, target, query)
        operation = "vector_search"
        floor = policy.floor_for(rag.config, spec)
        ask(target.model_id, group.own.get(target.model_id, ()))
    except Exception as e:
        failures.add(operation, e)
        return None
    others = [(model_id, members) for model_id, members in group.own.items() if model_id != target.model_id]
    for model_id, members in [*others, *((m, [partition]) for m, granting in group.granting.items() for partition in granting)]:
        try:
            ask(model_id, members)
        except Exception as e:
            failures.add("vector_search", e)
    if under:
        metrics.count(metrics.VECTOR_FLOOR_DROPPED, under)
    return asks or None


def _merged(*found: Sequence[VectorHit]) -> list[VectorHit]:
    """The hits of several searches, each chunk once, by cosine."""
    merged: dict[ChunkRef, VectorHit] = {}
    for hits in found:
        for hit in hits:
            merged.setdefault(hit.ref, hit)
    return sorted(merged.values(), key=lambda hit: -hit.cosine)


def _hit_of_older(hit: VectorHit, **ranks) -> Hit:
    """A vector hit of an item the text index does not hold, as a hit without text."""
    meta = {name: value for name, value in hit.meta.items() if name not in ("created_at", "version")}
    return Hit(ref=hit.ref, scope=hit.scope, parent=hit.parent, created_at=hit.meta.get("created_at") or None, meta=meta,
               cosine=hit.cosine, **ranks)


class _Sieve:
    """Which of the vector leg's hits stand (see the module's docstring), read
    nearest first until `candidates` do.

    `stored` is every chunk read from the text index so far. The hits come in
    pages, `candidates` at first and twice as many each time after: a read may
    be a connection of its own. The question about an item's chunk 0 goes with
    the next page, or in one read of its own when there is none; it is not
    asked when the absent chunk is itself chunk 0."""

    def __init__(self, rag, reach: _Reach, stored: dict[ChunkRef, StoredChunk],
                 vouched: dict[tuple[str, str, str], Optional[Item]]):
        self._rag = rag
        self._reach = reach
        self._stored = stored
        self._size = rag.config.candidates
        self._indexed = {ref.item for ref in stored}
        self._not_indexed: set[tuple[str, str, str]] = set()
        self._read = 0
        self._held: list[VectorHit] = []
        # Hits of older items the record store was not asked about, and hits whose item was not looked up.
        self._older: list[VectorHit] = []
        self._unknown: list[VectorHit] = []
        # What the record store said of the older items it was asked about; None for one it does not show.
        self.vouched = vouched

    def read(self, hits: Sequence[VectorHit]) -> None:
        page_size, start = max(self._size, 2 * self._read), 0
        while start < len(hits) and not self.enough():
            self._look_up(hits[start:start + page_size])
            start, page_size = start + page_size, page_size * 2
        self._read += len(hits)

    def enough(self) -> bool:
        if len(self._held) >= self._size:
            return True
        if len(self._held) + len(self._older) + len(self._unknown) < self._size:
            return False
        if self._unknown:
            self._look_up(())
        if self._older and len(self._held) + len(self._older) >= self._size:
            self._ask_records()
        return len(self._held) >= self._size

    def refused_below(self, wanted: int) -> bool:
        """Whether the record store refused older items and fewer than `wanted`
        hits stand for it. It is not asked when enough stand without them."""
        if len(self._held) >= wanted:
            return False
        if self._unknown:
            self._look_up(())
        if self._older:
            self._ask_records()
        return len(self._held) < wanted and not all(self.shows(item) for item in self.vouched.values())

    def standing(self) -> list[VectorHit]:
        """The nearest `candidates` that stand, best first, and among them the
        hits of older items not asked about yet: `hydrate` answers for those."""
        nearest = _merged(self._held)[:self._size]
        full = len(nearest) == self._size

        def matters(hit: VectorHit) -> bool:
            return not full or hit.cosine > nearest[-1].cosine

        self._unknown = [hit for hit in self._unknown if matters(hit)]
        if self._unknown:
            self._look_up(())
        return _merged(nearest, [hit for hit in self._older if matters(hit)])

    def says_the_filtered_fields(self, hit: VectorHit) -> Optional[bool]:
        """Whether our own record of the hit's item has a value in every field
        filtered on; None when there is no record of it here."""
        reach, chunk = self._reach, self._stored.get(hit.ref)
        if chunk is not None:
            scope, parent = chunk.scope, chunk.parent
        elif hit.ref.item in self._not_indexed:
            item, parent = self.vouched.get(hit.ref.item), hit.parent
            if item is None and (reach.parents is None or parent is not None):
                return None
            scope = item.scope if item is not None else None
        else:
            return None
        return (reach.scopes is None or scope is not None) and (reach.parents is None or parent is not None)

    def _look_up(self, page: Sequence[VectorHit]) -> None:
        firsts = [ChunkRef(*hit.ref.item, 0) for hit in self._unknown]
        wanted = list(dict.fromkeys([*(hit.ref for hit in page if hit.ref not in self._stored), *firsts]))
        if wanted:
            for chunk in self._rag.text.get(wanted):
                self._stored[chunk.ref] = chunk
                self._indexed.add(chunk.ref.item)
            self._not_indexed.update(ref.item for ref in wanted if ref.n == 0 and ref.item not in self._indexed)
        waiting, self._unknown = self._unknown, []
        for hit in [*waiting, *page]:
            if hit.ref in self._stored:
                if self._reach.holds(self._stored[hit.ref]):
                    self._held.append(hit)
            elif self._rag.records is None or hit.ref.item in self._indexed:
                continue
            elif hit.ref.item in self._not_indexed:
                self._keep_older(hit)
            else:
                self._unknown.append(hit)

    def _keep_older(self, hit: VectorHit) -> None:
        reach = self._reach
        if not (reach.sees(hit.ref) and _allowed(hit.ref.kind, reach.kinds) and _allowed(hit.parent, reach.parents)):
            return
        if hit.ref.item not in self.vouched:
            self._older.append(hit)
        elif self.shows(self.vouched[hit.ref.item]):
            self._held.append(hit)

    def shows(self, item: Optional[Item]) -> bool:
        return self._reach.shows(item)

    def _ask_records(self) -> None:
        hits = [_hit_of_older(hit) for hit in {hit.ref.item: hit for hit in reversed(self._older)}.values()]
        answered = {hit.ref.item: item for item, hit in _pair(self._rag.records.hydrate(self._reach.partitions, hits), hits)}
        self.vouched.update((hit.ref.item, answered.get(hit.ref.item)) for hit in hits)
        older, self._older = self._older, []
        for hit in older:
            self._keep_older(hit)


def _read_asks(rag, asks: Sequence[_Ask], reach: _Reach, sieve: _Sieve, top_n: int,
               failures: _Failures) -> dict[ChunkRef, ModelSpec]:
    """Puts the hits of one vector space through its sieve. The model each was found in."""
    hits = _merged(*(ask.hits for ask in asks))
    models: dict[ChunkRef, ModelSpec] = {}
    for ask in asks:
        for hit in ask.hits:
            models.setdefault(hit.ref, ask.spec)
    sieve.read(hits)
    again: list[tuple[_Ask, Collection[tuple[str, str]]]] = []
    if any(ask.cut_short for ask in asks) and not sieve.enough():
        again = [(ask, more_of) for ask in asks if (more_of := _worth_widening(ask, reach, sieve))]
    if not again and any(ask.full for ask in asks) and sieve.refused_below(min(top_n, rag.config.candidates)):
        again = [(ask, ()) for ask in asks if ask.full and not ask.cut_short]
    if again:
        wider = [(ask, _wider(rag, ask, more_of, reach, failures)) for ask, more_of in again]
        more = [hit for hit in _merged(*(found for _, found in wider)) if hit.ref not in models]
        for ask, found in wider:
            for hit in found:
                models.setdefault(hit.ref, ask.spec)
        sieve.read(more)
    return models


@dataclass(frozen=True)
class _Meaning:
    """What the vector leg found: `hits` by result, best first, and the model
    each hit was found in. `searched`: whether any model was asked. `vouched`:
    what the record store already said of older items (_Sieve.vouched)."""
    searched: bool
    hits: Mapping[Hashable, VectorHit]
    models: Mapping[ChunkRef, ModelSpec]
    vouched: Mapping[tuple[str, str, str], Optional[Item]]


def _vector_leg(rag, groups: Sequence[_Group], query: str, reach: _Reach, policy: Policy,
                embedded: Mapping[str, Sequence[float]], stored: dict[ChunkRef, StoredChunk], top_n: int,
                unit: Callable[[ChunkRef], Hashable], failures: _Failures) -> _Meaning:
    """Each vector space makes a list of its own. A cosine of one says nothing
    beside one of another, so the lists are put together by rank: a result
    stands where its better list has it, and counts once, because an item
    being embedded again has vectors in both."""
    spaces: dict[tuple[str, int], list[_Ask]] = {}
    for group in groups:
        for ask in _group_asks(rag, group, query, reach, policy, embedded, failures) or ():
            spaces.setdefault(ask.spec.space, []).append(ask)
    vouched: dict[tuple[str, str, str], Optional[Item]] = {}
    models: dict[ChunkRef, ModelSpec] = {}
    ranked: list[tuple[int, int, Hashable, VectorHit]] = []
    for which, asks in enumerate(spaces.values()):
        sieve = _Sieve(rag, reach, stored, vouched)
        found_in = _read_asks(rag, asks, reach, sieve, top_n, failures)
        best: dict[Hashable, VectorHit] = {}
        for hit in sieve.standing():
            best.setdefault(unit(hit.ref), hit)
        ranked += [(rank, which, found_unit, hit) for rank, (found_unit, hit) in enumerate(best.items())]
        for hit in best.values():
            models.setdefault(hit.ref, found_in[hit.ref])
    hits: dict[Hashable, VectorHit] = {}
    for _, _, found_unit, hit in sorted(ranked, key=lambda entry: entry[:2]):
        hits.setdefault(found_unit, hit)
    return _Meaning(bool(spaces), hits, models, vouched)


def _keyword_leg(rag, terms: Sequence[str], words: Sequence[str], reach: _Reach, policy: Policy) -> list[TextHit]:
    found = [hit for partitions, filters in reach.asks()
             for hit in rag.text.search(partitions, terms, limit=rag.config.candidates, match_all=policy.match_all,
                                        identifier_words=words, **filters)
             if reach.holds(hit.chunk)]
    if reach.own and reach.granted:
        found.sort(key=lambda hit: -hit.rank)
    return found[:rag.config.candidates]


def _held(hit: TextHit, terms: Sequence[str], words: Sequence[str], policy: Policy, needed: int) -> int:
    """The query words the chunk was matched by, for `min_terms`: its terms, the
    last as a prefix when the policy asked for that, or every identifier word
    when it came from the identifier index."""
    held = hit.matched_terms
    if held >= needed:
        return held
    text = hit.chunk.text
    if policy.match_all:
        held = max(held, search_terms.matched_terms(text, terms, prefix_last=True))
    if held < needed and words and search_terms.identifier_matches(search_terms.identifiers(text), words):
        held = max(held, len(set(words)))
    return held


def _pair(items: Sequence[Item], hits: Sequence[Hit]) -> list[tuple[Item, Hit]]:
    """Each result with the hit it was made from; a result made from no hit is left out."""
    waiting: dict[tuple[str, str, str], deque[Hit]] = {}
    for hit in hits:
        waiting.setdefault(hit.ref.item, deque()).append(hit)
    pairs = []
    for item in items:
        queue = waiting.get((item.partition, item.kind, item.key))
        if queue:
            pairs.append((item, queue.popleft()))
    return pairs


def _shown(rag, reach: _Reach, hits: Sequence[Hit], vouched: Mapping[tuple[str, str, str], Optional[Item]],
           older: Collection[ChunkRef]) -> list[tuple[Item, Hit]]:
    """The hits the record store shows, each with its result, in their order.
    What it said of an older item before the cut is not asked again."""
    unasked = [hit for hit in hits if vouched.get(hit.ref.item) is None]
    pairs = _pair(rag.records.hydrate(reach.partitions, unasked), unasked) if unasked or not hits else []
    pairs = [(item, hit) for item, hit in pairs if hit.ref not in older or reach.shows(item)]
    if len(unasked) == len(hits):
        return pairs
    items = {hit.ref: item for item, hit in pairs}
    asked = {hit.ref: vouched[hit.ref.item] for hit in hits if vouched.get(hit.ref.item) is not None}
    return [(item, hit) for hit in hits if (item := items.get(hit.ref) or asked.get(hit.ref)) is not None]


def _one_per_parent(pairs: Sequence[tuple[Item, Hit]]) -> list[tuple[Item, Hit]]:
    """The best result under each parent. After the record store dropped what
    it does not show: another item of the parent then stands for it."""
    best: dict[tuple, tuple[Item, Hit]] = {}
    for item, hit in pairs:
        group = hit.ref.item if hit.parent is None else (hit.ref.partition, hit.ref.kind, None, hit.parent)
        best.setdefault(group, (item, hit))
    return list(best.values())


def _with_texts(rag, pairs: list[tuple[Item, Hit]], older: Collection[ChunkRef],
                models: Mapping[ChunkRef, ModelSpec], failures: _Failures) -> list[tuple[Item, Hit]]:
    """The results, those of older items with their text from the vector store.
    One it has no text of, or cannot be asked about now, stays without."""
    by_model: dict[str, list[ChunkRef]] = {}
    for _, hit in pairs:
        if hit.ref in older:
            by_model.setdefault(models[hit.ref].id, []).append(hit.ref)
    texts: dict[ChunkRef, str] = {}
    for refs in by_model.values():
        try:
            texts.update(rag.vectors.texts(refs, models[refs[0]]))
        except Exception as e:
            failures.add(TEXTS, e)
    return [(item, replace(hit, text=texts.get(hit.ref, "")) if hit.ref in older else hit) for item, hit in pairs]


def hybrid(rag, partitions: Sequence[str], query: str, *, kinds: Optional[Sequence[str]] = None,
           scopes: Optional[Sequence[str]] = None, parents: Optional[Sequence[str]] = None, top_n: int = 20,
           policy: Optional[Policy] = None, targets: Optional[Mapping[str, EmbedTarget]] = None,
           grants: Optional[Grants] = None, earlier: Optional[EarlierTargets] = None,
           embedded: Optional[Mapping[str, Sequence[float]]] = None, searcher: Optional[str] = None) -> SearchResult:
    """The best `top_n` results for the query in the searcher's own `partitions`
    and among the items `grants` names in other ones. Whoever calls decides
    what is granted: nothing else is ever returned.

    `targets` gives the EmbedTarget of each of `partitions`; one without is
    searched by words only. With no `partitions`, it may hold the one target
    of whoever searches. Any other partition's target is a ValueError.
    `searcher` says who searches: with no `partitions` they may then be among
    `grants` themselves, for a search of some of their own items only.

    With `earlier`, the partitions are also searched in every other model they
    have vectors of. `embedded` has the query's vectors by model id, where the
    host made them already: no vendor is asked for one in those models."""
    policy = policy or search_policy(rag.config)
    own = _own_targets(partitions, grants, targets, searcher)
    with metrics.timed(metrics.SEARCH_LATENCY, leg=LEG_TOTAL):
        result = _search(rag, _Reach.of(partitions, grants, kinds, scopes, parents), query or "", top_n, policy, own,
                         earlier, embedded or {})
    metrics.count(metrics.SEARCH_REQUESTS, policy=policy.name, mode=result.mode)
    return result


def _search(rag, reach: _Reach, query: str, top_n: int, policy: Policy,
            targets: Mapping[str, EmbedTarget], earlier: Optional[EarlierTargets],
            embedded: Mapping[str, Sequence[float]]) -> SearchResult:
    query = search_terms.cut(query, rag.config.query_max_chars)
    if not query.strip() or not reach.partitions or top_n <= 0:
        return SearchResult([], [], MODE_KEYWORD_ONLY)
    wording = search_terms.wording(query, rag.config.query_max_words)
    terms = search_terms.query_terms(wording, telling=not policy.match_all)
    words = search_terms.identifier_words(wording)
    by_item = policy.granularity != GRANULARITY_CHUNK

    def unit(ref: ChunkRef) -> Hashable:
        return ref.item if by_item else ref

    text_hits: list[TextHit] = []
    if terms or words:
        with metrics.timed(metrics.SEARCH_LATENCY, leg=LEG_KEYWORD):
            text_hits = _keyword_leg(rag, terms, words, reach, policy)

    failures = _Failures()
    with metrics.timed(metrics.SEARCH_LATENCY, leg=LEG_VECTOR):
        stored = {hit.chunk.ref: hit.chunk for hit in text_hits}
        groups = _groups(reach, targets)
        if earlier is not None and rag.vectors is not None:
            groups = _with_earlier(rag, groups, reach, targets, earlier, failures)
        meaning = _vector_leg(rag, groups, query, reach, policy, embedded, stored, top_n, unit, failures)
    by_meaning, searched = meaning.hits, meaning.searched
    older = {hit.ref for hit in by_meaning.values() if hit.ref not in stored}

    by_words: dict[Hashable, tuple[TextHit, int]] = {}
    too_few = 0
    needed = policy.min_terms if searched else min(policy.min_terms, max(1, len(terms)))
    for hit in text_hits:
        held = _held(hit, terms, words, policy, needed)
        if held < needed and unit(hit.chunk.ref) not in by_meaning:
            too_few += 1
            continue
        by_words.setdefault(unit(hit.chunk.ref), (hit, held))
    if too_few:
        metrics.count(metrics.MIN_TERMS_DROPPED, too_few)
    metrics.observe(metrics.LEG_HITS, len(by_words), leg=LEG_KEYWORD)
    metrics.observe(metrics.LEG_HITS, len(by_meaning), leg=LEG_VECTOR)

    hits: list[Hit] = []
    fused = reciprocal_rank_fusion([list(by_words), list(by_meaning)], k=rag.config.rrf_k)
    for found_unit, score, (keyword_rank, vector_rank) in fused:
        by_word, by_vector = by_words.get(found_unit), by_meaning.get(found_unit)
        if by_word is None and by_vector.ref in older:
            hits.append(_hit_of_older(by_vector, vector_rank=vector_rank, score=score))
            continue
        # Per item, the chunk shown is the one the words matched (its snippet shows them); the cosine is the item's best.
        chunk = by_word[0].chunk if by_word is not None else stored[by_vector.ref]
        hits.append(Hit(ref=chunk.ref, text=chunk.text, scope=chunk.scope, parent=chunk.parent,
                        created_at=chunk.created_at, meta=chunk.meta,
                        cosine=by_vector.cosine if by_vector is not None else None,
                        matched_terms=by_word[1] if by_word is not None else search_terms.matched_terms(chunk.text, terms),
                        keyword_rank=keyword_rank, vector_rank=vector_rank, score=score))

    if rag.records is not None:
        pairs = _shown(rag, reach, hits, meaning.vouched, older)
    else:
        pairs = [(Item(hit.ref.partition, hit.ref.kind, hit.ref.key, created_at=hit.created_at, meta=dict(hit.meta)), hit)
                 for hit in hits]
    if policy.granularity == GRANULARITY_PARENT:
        pairs = _one_per_parent(pairs)
    pairs = _with_texts(rag, pairs[:top_n], older, meaning.models, failures)
    shown_by = search_terms.snippet_words(wording)
    items = [replace(item, snippet=item.snippet or search_terms.snippet_of(hit.text, shown_by), score=hit.cosine,
                     match=hit.match) for item, hit in pairs]
    metrics.observe(metrics.FUSED_RESULTS, len(items))
    mode = MODE_KEYWORD_ONLY if not searched else (MODE_HYBRID if terms or words else MODE_SEMANTIC_ONLY)
    return SearchResult(items, [hit for _, hit in pairs], mode, part_failed=failures.any)
