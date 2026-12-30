"""Copies a customer's vectors from the collections by type (zilliz_by_type)
to those by size (zilliz), once and with their vectors: no model is asked.

The stored item decides. An item is copied when its record is there, its older
rows say all of its present text and nothing else, it may be embedded, it does
not wait to be embedded, and it has no vectors of the family yet.
What a row is labelled with is its record's; only its text and its vector are
the older row's. The text index is not touched: an older item it does not hold
is found by its meaning, as before.

Saves and deletions run beside this. Nothing locks an item, so all of this is
asked again after its rows are written, and what does not hold any more is
taken back:

* a save has changed the record, or waits in the queue, or has written its own
  vectors: those are other entries (zilliz.COPIED), which stay;
* a deletion has taken the record, or the permission, or the older rows: it
  clears those first and the new ones after them (ZillizVectors.delete), so
  either it finds what was written here, or this finds the older rows gone.

`keep` stores how far the copy is, before each group of items is written and
with the group in it. A copy that is stopped anywhere, a killed process too,
looks at that group again first: what it finds of its own is judged as if it
had just been written. So a copy may be stopped and repeated at any point.

Rows are read from, and written to, the customer's own cluster. Nothing is
deleted from the older collections, and none is dropped.
"""
import json
import logging
import time
from collections import Counter
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Callable, Mapping, NamedTuple, Optional, Sequence

from encoding_library.adapters import zilliz
from encoding_library.adapters.zilliz import NameTaken, VectorStoreFull, ZillizVectors
from encoding_library.adapters.zilliz_by_type import TEXT_FIELD, VECTOR_FIELD, VERSION_FIELD, ByType, Source
from encoding_library.adapters.zilliz_requests import ID_FIELD
from encoding_library.core import metrics
from encoding_library.core.index.vectors import covers
from encoding_library.core.pipeline import batch
from encoding_library.core.pipeline.ingest import PermissionUnknown
from encoding_library.core.pipeline.stores import STATE_FAILED
from encoding_library.core.registry import ModelSpec, UnknownModel
from encoding_library.core.types import WORDS_ONLY, Doc, VectorRow

if TYPE_CHECKING:
    from encoding_library.core.rag import Rag

logger = logging.getLogger(__name__)

# Rows that are read and written together: a vector of 3,072 numbers and its text are up to 80 KB.
GROUP_ROWS = 200
_OLDER_META = ("title", "client", "category")

COPIED, TAKEN_BACK, HAS_VECTORS, NOT_THE_ITEMS, WAITS = "copied", "taken_back", "has_vectors", "not_the_items", "waits"
NOT_ALLOWED = "not_allowed"
# The older collection a copied entry is from: a field no other entry has.
FROM_FIELD = "copied_from"


@dataclass(frozen=True)
class CopyReport:
    """`items` by what became of them. `done`: every collection was gone
    through, but for those of kinds that may not be embedded now. `code`: why
    some could not be, none of them the items' own; they are gone on with next
    time. `skipped`: collections by the reason no copy will ever be made from
    them. `looked`: items looked at."""
    items: Mapping[str, int]
    done: bool
    looked: int = 0
    code: Optional[str] = None
    skipped: Mapping[str, int] = field(default_factory=dict)


class _State:
    """How far each collection's kind is copied: the last key done, or that all are."""

    def __init__(self, stored: Optional[str]):
        stored = json.loads(stored) if stored else {}
        self._after: dict[str, Optional[str]] = dict(stored.get("after", {}))
        self._done: set[str] = set(stored.get("done", ()))
        self._in_hand: dict[str, list[str]] = dict(stored.get("inHand", {}))

    @staticmethod
    def _name(source: Source) -> str:
        return f"{source.collection}|{source.kind}"

    def after(self, source: Source) -> str:
        return self._after.get(self._name(source)) or ""

    def in_hand(self, source: Source) -> list[str]:
        return self._in_hand.get(self._name(source), [])

    def is_done(self, source: Source) -> bool:
        return self._name(source) in self._done

    def begin(self, source: Source, keys: Sequence[str]) -> None:
        self._in_hand[self._name(source)] = list(keys)

    def end(self, source: Source) -> None:
        self._after[self._name(source)] = max(*self._in_hand.pop(self._name(source)), self.after(source))

    def let_go(self, source: Source) -> None:
        """The group in hand is not copied, and its items are still to be."""
        self._in_hand.pop(self._name(source), None)

    def finish(self, source: Source) -> None:
        self._after.pop(self._name(source), None)
        self._done.add(self._name(source))

    def stored(self) -> str:
        return json.dumps({"after": self._after, "done": sorted(self._done), "inHand": self._in_hand})


@dataclass(frozen=True)
class _Older:
    """An item's older rows by chunk number."""
    rows: Mapping[int, dict]

    @property
    def texts(self) -> list[str]:
        return [self.rows[n].get(TEXT_FIELD) or "" for n in sorted(self.rows)]


class _Entry(NamedTuple):
    """`mine`: copied, and from the collection in hand. An item may be in two
    of one family, or in both places of a part; the first copy stands."""
    id: str
    n: int
    mine: bool


class _Copy:
    def __init__(self, rag: "Rag", vectors: ZillizVectors, partition: str, source: Source, spec: ModelSpec, made_with: str):
        self._rag = rag
        self._vectors = vectors
        self._source = source
        self._spec = spec
        self._made_with = made_with
        self._partition = partition
        self._tenant = vectors.open(partition, writes=True)
        self._older = ByType(self._tenant)
        self.tally: Counter = Counter()

    # --- what there is -----------------------------------------------------------
    def _rows(self, keys: Sequence[str], *, vectors: bool = False) -> dict[str, _Older]:
        place = self._source.place
        fields = [f for f in (place.parent_field, TEXT_FIELD, VERSION_FIELD if place.versioned else None,
                              zilliz.MADE_FROM_FIELD) if f]
        if vectors:
            fields += [VECTOR_FIELD, zilliz.CREATED_AT_FIELD, *(f for f in _OLDER_META if f != "category" or place.versioned)]
        found: dict[str, dict[int, dict]] = {}
        for key, n, row in self._older.rows(self._source, keys, fields):
            found.setdefault(key, {})[n] = row
        return {key: _Older(rows) for key, rows in found.items()}

    def _entries(self, name: str, keys: Sequence[str]) -> dict[str, list[_Entry]]:
        """What these items have by now, whoever wrote it."""
        found: dict[str, list[_Entry]] = {}
        for expression in self._tenant.filters((zilliz.KEY_FIELD, keys), rows=self._labels()):
            for row in self._tenant.when_loaded(lambda: self._tenant.query(
                    name, expression, [ID_FIELD, zilliz.KEY_FIELD, zilliz.NUMBER_FIELD, FROM_FIELD], strong=True)):
                stored = str(row[ID_FIELD])
                mine = zilliz.is_copied(stored) and row.get(FROM_FIELD) == self._source.collection
                found.setdefault(row[zilliz.KEY_FIELD], []).append(_Entry(stored, int(row[zilliz.NUMBER_FIELD]), mine))
        return found

    def _labels(self) -> str:
        return self._vectors.labelled(self._spec, [self._source.kind])

    def _document(self, key: str, older: _Older) -> Optional[Doc]:
        """The item's document, when its older rows are of its present text."""
        place = self._source.place
        first = older.rows[min(older.rows)]
        parent = first.get(place.parent_field) or None if place.parent_field else None
        if place.parent_field and parent is None:
            return None
        doc = self._rag.records.load(self._partition, self._source.kind, key, parent=parent)
        if doc is None or not doc.text or doc.meta.get(WORDS_ONLY) or not covers(doc.text, older.texts):
            return None
        if place.versioned and any(int(row.get(VERSION_FIELD) or 0) > doc.version for row in older.rows.values()):
            return None
        return doc

    def _waits(self, key: str) -> bool:
        row = self._rag.pending.get(self._partition, self._source.kind, key)
        return row is not None and row.state != STATE_FAILED

    # --- what is done ------------------------------------------------------------
    def items(self) -> dict[str, int]:
        return self._older.items(self._source)

    def withdraw(self, keys: Sequence[str]) -> None:
        """Takes back what a stopped copy left of these items, which may not be embedded any more."""
        name = self._vectors.held_in(self._tenant, self._spec)
        if name is not None:
            found = self._entries(name, keys)
            self._take_back(name, [entry.id for entries in found.values() for entry in entries if entry.mine])
        self.tally[NOT_ALLOWED] += len(keys)

    def group(self, keys: Sequence[str]) -> bool:
        """Copies what of these items is to be copied, and takes back what is
        not. Whether they may still be embedded: if not, nothing of them is
        left, and they are still to be copied."""
        name = self._vectors.ensure(self._tenant, self._spec)
        older, entries = self._rows(keys, vectors=True), self._entries(name, keys)
        records: list[dict] = []
        written: list[str] = []
        for key in keys:
            mine = [entry for entry in entries.get(key, ()) if entry.mine]
            code, doc = None, None
            if len(mine) < len(entries.get(key, ())):
                code = HAS_VECTORS
            elif key not in older or (doc := self._document(key, older[key])) is None:
                code = NOT_THE_ITEMS
            elif self._waits(key):
                code = WAITS
            if code is None and {entry.n for entry in mine} == set(older[key].rows):
                written.append(key)
                continue
            self._take_back(name, [entry.id for entry in mine])
            if code is not None:
                self.tally[code] += 1
                continue
            records += [{**self._vectors.record(self._partition, self._source.kind, self._spec, row, copied_with=self._made_with),
                         FROM_FIELD: self._source.collection} for row in self._as_the_record_says(doc, older[key])]
            written.append(key)
        self._vectors.insert(self._tenant, name, records)
        return self._confirm(name, written)

    @staticmethod
    def _as_the_record_says(doc: Doc, older: _Older) -> list[VectorRow]:
        rows = []
        for n, row in sorted(older.rows.items()):
            meta = {**{field: row[field] for field in _OLDER_META if row.get(field)}, **doc.meta}
            rows.append(VectorRow(doc.key, n, row[VECTOR_FIELD], doc.version, row.get(TEXT_FIELD), doc.scope, doc.parent,
                                  doc.created_at or row.get(zilliz.CREATED_AT_FIELD), meta, row.get(zilliz.MADE_FROM_FIELD) or ""))
        return rows

    def _confirm(self, name: str, keys: Sequence[str]) -> bool:
        """Asks everything again of what is written now. The queue first: a
        save's row leaves it only after its vectors are there, and those are
        looked for after it."""
        if not keys:
            return True
        waiting = {key for key in keys if self._waits(key)}
        entries, older = self._entries(name, keys), self._rows(keys)
        if not may_embed(self._rag, self._partition, self._source.kind):
            self._take_back(name, [entry.id for found in entries.values() for entry in found if entry.mine])
            self.tally[NOT_ALLOWED] += len(keys)
            return False
        for key in keys:
            mine = [entry.id for entry in entries.get(key, ()) if entry.mine]
            holds = (key not in waiting and len(mine) == len(entries.get(key, ())) and key in older
                     and self._document(key, older[key]) is not None)
            if not holds:
                self._take_back(name, mine)
            self.tally[COPIED if holds else TAKEN_BACK] += 1
        return True

    def _take_back(self, name: str, ids: Sequence[str]) -> None:
        if ids:
            for expression in self._tenant.filters((ID_FIELD, ids), rows=self._labels()):
                self._tenant.delete(name, expression)


def may_embed(rag: "Rag", partition: str, kind: str) -> bool:
    allowed = batch.may_embed(rag, partition, kind)
    if allowed is None:
        raise PermissionUnknown(batch.CONSENT_UNKNOWN)
    return allowed


def _groups(keys: Sequence[str], rows_of: Mapping[str, int], most: int) -> list[list[str]]:
    groups: list[list[str]] = []
    rows = 0
    for key in keys:
        if not groups or rows + rows_of.get(key, 0) > most:
            groups.append([])
            rows = 0
        groups[-1].append(key)
        rows += rows_of.get(key, 0)
    return groups


def copy_older(rag: "Rag", vectors: ZillizVectors, partition: str, *, stored: Optional[str], keep: Callable[[str], None],
               undescribed_model: str, limit: int, deadline: float) -> CopyReport:
    """Goes on with a partition's copy: up to `limit` items, and no group is
    begun after `deadline`, in epoch seconds. `stored` is what `keep` was last
    given, None for a new copy. The host sees to it that no two copies of a
    partition run at once. `vectors` is the partition's own cluster.
    `undescribed_model`: the model of the older collections that say of none
    that they were made with it and carry its name.

    Raises what a store raises, and PermissionUnknown; the copy goes on from
    where it is. A cluster without room for a size is said in the report: the
    collections of the other sizes are copied all the same."""
    state, tally, skipped, looked = _State(stored), Counter(), Counter(), 0
    code: Optional[str] = None

    def report(done: bool) -> CopyReport:
        return CopyReport(dict(tally), done, looked, code, dict(skipped))

    with metrics.adapter_call(zilliz.ADAPTER, "copy_older"):
        by_type = ByType(vectors.open(partition))
        sources = by_type.sources()
        for source in sources:
            if state.is_done(source):
                continue
            spec, made_with, reason = _model_of(rag, by_type, source, undescribed_model)
            allowed = may_embed(rag, partition, source.kind)
            if spec is not None and not allowed:
                if state.in_hand(source):
                    _Copy(rag, vectors, partition, source, spec, made_with).withdraw(state.in_hand(source))
                    state.let_go(source)
                    keep(state.stored())
                continue
            if spec is None:
                skipped[reason] += 1
                logger.warning("An older collection is not copied: code=%s", reason)
                state.finish(source)
                keep(state.stored())
                continue
            copy = _Copy(rag, vectors, partition, source, spec, made_with)
            try:
                looked += _through(copy, source, state, keep, limit - looked, deadline)
            except (VectorStoreFull, NameTaken) as e:
                code = type(e).__name__
                continue
            finally:
                tally += copy.tally
            if not state.is_done(source):
                break
        return report(all(state.is_done(source) for source in sources))


def _model_of(rag: "Rag", by_type: ByType, source: Source, undescribed_model: str) -> tuple[Optional[ModelSpec], str, str]:
    model, dims, description = by_type.made_with(source.collection, undescribed_model)
    if model is None:
        return None, "", "not_ours"
    try:
        spec = rag.spec(model)
    except UnknownModel:
        return None, "", batch.MODEL_UNKNOWN
    if dims != spec.dims:
        return None, "", batch.WRONG_DIMS
    return spec, zilliz.made_as_described(description), ""


def _through(copy: _Copy, source: Source, state: _State, keep: Callable[[str], None], limit: int, deadline: float) -> int:
    """How many items were looked at. The source is finished in `state` unless the limit, the deadline or the end of the
    permission came first."""
    rows_of, looked = copy.items(), 0
    left = sorted(key for key in rows_of if key > state.after(source) and key not in state.in_hand(source))
    groups = [state.in_hand(source)] if state.in_hand(source) else []
    for group in [*groups, *_groups(left, rows_of, GROUP_ROWS)]:
        if looked >= limit or time.time() >= deadline:
            if looked:
                keep(state.stored())
            return looked
        # Never cut: the limit is about how much, and a group has at most GROUP_ROWS rows.
        state.begin(source, group)
        keep(state.stored())
        allowed = copy.group(group)
        looked += len(group)
        if not allowed:
            state.let_go(source)
            keep(state.stored())
            return looked
        state.end(source)
    state.finish(source)
    keep(state.stored())
    return looked
