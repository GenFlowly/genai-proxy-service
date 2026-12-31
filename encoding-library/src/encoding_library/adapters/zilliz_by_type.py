"""The collections that held vectors before those of adapters.zilliz: one for
each type and model, `{type}_{model}`. Nothing is written to them any more and
no search reads them. They are cleared with what is deleted, and copied from
once (adapters.zilliz_copy). None is ever dropped here: that is the owner's.

A row's fields are those of tests/engine_rows.py. A part's rows lie among the
instructions', whose key field is empty in them, or in a `parts_{model}`
collection of before that. The `notes_{model}` collections are
of a kind that is no more: they are cleared with their partition, and nothing
else touches them. Vectors under another token (`email_...`) are the host's.

A row's id has one of these forms (split_chunk_id):

* `<hash of the partition>:{key}_{n}`;
* `{key}_{n}`, `{key}#{n}`, `{kind}:{key}#{n}` or `{key}`, which do not name
  the customer.

Milvus deletes by id, and the filter only finds the ids: a delete removes
every row of the same id in the same physical partition (of 16), another
customer's too. So on a cluster several customers share, and for a key two of
them hold, deleting one's item can remove the other's vectors of the older
forms. No filter avoids it.
"""
import hashlib
import json
import re
from typing import Iterator, NamedTuple, Optional, Sequence

from encoding_library.adapters.zilliz_requests import CUSTOMER_ID_FIELD, ID_FIELD, Tenant, in_filter, together
from encoding_library.core.registry import split_model_id

VECTOR_FIELD = "vector"
TEXT_FIELD = "note_value"
VERSION_FIELD = "version"
PARTITION_DIGITS = 16
_NUMBERED_ID = re.compile(r"(.+)[_#]([0-9]+)", re.DOTALL)


class Place(NamedTuple):
    """Collections with rows of a kind. `token` starts their names; `rows` is
    the condition only that kind's rows meet there (None: every row is one).
    It asks a field each row of the collection has: a condition on a dynamic
    field is never met by a row without it, not even a negated one."""
    token: str
    key_field: str
    parent_field: Optional[str] = None
    versioned: bool = False
    rows: Optional[str] = None


PLACES: dict[str, tuple[Place, ...]] = {
    "conversation": (Place("conversation", "message_key", parent_field="conversation_key"),),
    "memory": (Place("memory", "memory_key"),),
    "instruction": (Place("instructions", "instruction_key", versioned=True, rows='instruction_key != ""'),),
    "part": (Place("instructions", "part_key", versioned=True, rows='instruction_key == ""'),
             Place("parts", "part_key", versioned=True)),
}
TOKENS = frozenset({"notes", *(place.token for places in PLACES.values() for place in places)})


class Source(NamedTuple):
    """One kind's rows in one collection."""
    collection: str
    kind: str
    place: Place


def token_of(name: str) -> Optional[str]:
    token, separator, model = name.partition("_")
    return token if separator and model and token in TOKENS else None


def named(token: str, model_name: str) -> str:
    return f"{token}_{model_name.replace('-', '_')}"


def owner(partition: str) -> str:
    """What the newest form of a partition's ids starts with."""
    return hashlib.sha256(partition.encode("utf-8")).hexdigest()[:PARTITION_DIGITS] + ":"


def split_chunk_id(value: str, key: str) -> int:
    """The chunk's number in a stored id of the item `key`: what follows the
    last separator, 0 for an id without one. A key may itself end in a
    separator and digits, so an id that is the key is chunk 0."""
    match = None if value == key else _NUMBERED_ID.fullmatch(value)
    return int(match.group(2)) if match else 0


def _description(described: dict) -> dict:
    try:
        meta = json.loads(described.get("description") or "")
    except (ValueError, TypeError):
        return {}
    return meta if isinstance(meta, dict) and "model_name" in meta else {}


class ByType:
    """One partition's rows in the collections by type of its cluster."""

    def __init__(self, tenant: Tenant):
        self._tenant = tenant
        self._names = sorted(tenant.client.list_collections())

    @property
    def names(self) -> list[str]:
        """Every collection of the cluster."""
        return self._names

    def sources(self, kind: Optional[str] = None) -> list[Source]:
        wanted = PLACES if kind is None else {kind: PLACES.get(kind, ())}
        return [Source(name, one, place) for name in self._names for one, places in wanted.items() for place in places
                if token_of(name) == place.token]

    def _has_fields(self, name: str, fields: Sequence[str]) -> bool:
        """Whether a collection has these fields. On a customer's own cluster
        one that others made may have a name like ours."""
        from pymilvus import DataType

        described = self._tenant.client.describe_collection(name) or {}
        types = {f.get("name"): f.get("type") for f in described.get("fields") or ()}
        return all(types.get(field) == DataType.VARCHAR for field in fields)

    def _is_anothers(self, name: str, *fields: Optional[str]) -> bool:
        return not self._has_fields(name, [ID_FIELD, CUSTOMER_ID_FIELD, *(f for f in fields if f)])

    def delete(self, kind: Optional[str] = None, *, keys: Optional[Sequence[str]] = None,
               model: Optional[str] = None) -> int:
        """The partition's rows: all, those of the notes too, one kind's, or
        those of `keys`, in every model's collection or one."""
        if kind is None:
            places = [(name, None, None) for name in self._names if token_of(name) is not None]
        else:
            places = [(source.collection, source.place.key_field, source.place.rows) for source in self.sources(kind)]
        removed = 0
        for name, key_field, rows in places:
            if model is not None and name != named(token_of(name), split_model_id(model)[1]):
                continue
            conditions = [] if keys is None else [(key_field, keys)]
            try:
                for expression in self._tenant.filters(*conditions, rows=rows):
                    removed += self._tenant.delete(name, expression)
            except Exception:
                if not self._is_anothers(name):
                    raise
        return removed

    def keys(self, kind: str, *, parent: Optional[str] = None) -> dict[str, Optional[str]]:
        found: dict[str, Optional[str]] = {}
        for source in self.sources(kind):
            place = source.place
            if parent is not None and place.parent_field is None:
                continue
            of_parent = None if parent is None else in_filter(place.parent_field, [parent])
            fields = [f for f in (place.key_field, place.parent_field) if f]
            try:
                for row in self._tenant.every_row(source.collection, together(place.rows, of_parent), fields):
                    if row.get(place.key_field):
                        found[row[place.key_field]] = (row.get(place.parent_field) or None) if place.parent_field else None
            except Exception:
                if not self._is_anothers(source.collection, place.parent_field):
                    raise
        return found

    def made_with(self, name: str, undescribed_model: str) -> tuple[Optional[str], Optional[int], dict]:
        """(model id, dimensions, what its description says) of a collection.
        No model for one that is not the rows' collection of the model it is
        named by, or that others made. One that says of no model that it was
        made with it is of `undescribed_model` when it is named by that."""
        described = self._tenant.client.describe_collection(name) or {}
        fields = {f.get("name"): f for f in described.get("fields") or ()}
        meta = _description(described)
        dims = ((fields.get(VECTOR_FIELD) or {}).get("params") or {}).get("dim")
        if not {ID_FIELD, VECTOR_FIELD, TEXT_FIELD} <= set(fields) or not (fields.get(CUSTOMER_ID_FIELD) or {}).get("is_partition_key"):
            return None, None, {}
        vendor, model_name = meta.get("model_type"), meta.get("model_name")
        if not vendor or not model_name:
            vendor, model_name = split_model_id(undescribed_model)
        model = f"{vendor}/{model_name}" if name == named(token_of(name), model_name) else None
        return model, int(dims) if dims is not None else None, meta

    def items(self, source: Source) -> dict[str, int]:
        """The kind's items there, each with the number of its rows."""
        found: dict[str, int] = {}
        for row in self._tenant.every_row(source.collection, source.place.rows, [source.place.key_field]):
            key = row.get(source.place.key_field)
            if key:
                found[key] = found.get(key, 0) + 1
        return found

    def rows(self, source: Source, keys: Sequence[str], fields: Sequence[str] = ()) -> Iterator[tuple[str, int, dict]]:
        """(key, chunk number, row) of these items, as they are now. A chunk stored in two forms comes
        twice, the newest form last."""
        key_field, ours = source.place.key_field, owner(self._tenant.partition)
        for expression in self._tenant.filters((key_field, keys), rows=source.place.rows):
            rows = self._tenant.query(source.collection, expression, [ID_FIELD, key_field, *fields], strong=True)
            for row in sorted(rows, key=lambda row: str(row[ID_FIELD]).startswith(ours)):
                yield row[key_field], split_chunk_id(str(row[ID_FIELD]), row[key_field]), row
