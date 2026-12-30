"""How the customers' items lie in the shared collections of a Zilliz cluster,
for the deletions of hosts/cloud/routes/vector_deletions.py.

`rag_vectors_{size}` collections hold every kind of item, and an entry names
its kind, its key and the item it belongs to (encoding_library.adapters.zilliz).

`{type}_{model}` collections are of before those. Nothing is written to them,
and their rows are copied to the ones by size: a deletion clears them first,
so that what it deletes is not copied once more. A part's rows live in the
instructions collections, and the row says which of the two it is: a part's
`instruction_key` is empty and its `part_key`, a dynamic field, names the part.
A `parts_{model}` collection is an earlier one still.
"""
from typing import Iterator, Optional

INSTRUCTIONS = "instructions"
PARTS = "parts"
CONVERSATION = "conversation"
# The kind an entry by size has, for each data type; notes have none there.
_KINDS = {CONVERSATION: "conversation", "memory": "memory", INSTRUCTIONS: "instruction", PARTS: "part"}


def data_types_in(collection_type: Optional[str]) -> tuple[str, ...]:
    """The data types whose rows a collection of this type can hold."""
    if collection_type is None:
        return ()
    return (INSTRUCTIONS, PARTS) if collection_type == INSTRUCTIONS else (collection_type,)


def rows_of(collection_type: str, data_type: str) -> Optional[str]:
    """The condition that picks a data type's rows out of a collection; None where every row is one.
    It asks `instruction_key`, which each row there has: a condition on `part_key` is never met by a
    row without that field, not even a negated one."""
    if collection_type != INSTRUCTIONS:
        return None
    return 'instruction_key == ""' if data_type == PARTS else 'instruction_key != ""'


def by_size(client, names) -> Iterator[str]:
    """Those of the collections that hold vectors by their size. On a
    customer's own cluster another collection may have such a name: it is not
    ours, and is left alone."""
    from encoding_library.adapters.zilliz import our_collections

    return our_collections(client, names)


def entries_of(data_type: str, key: Optional[str] = None) -> Optional[str]:
    """The condition that picks out of a collection by size a data type's entries, or one item's: for
    conversations those of the conversation `key`. None for a type that has none there."""
    kind = _KINDS.get(data_type)
    if kind is None:
        return None
    of_kind = f'kind == "{kind}"'
    if key is None:
        return of_kind
    return f'{of_kind} and {"parent" if data_type == CONVERSATION else "item_key"} == "{escaped(key)}"'


def escaped(value: str) -> str:
    """The value as it may stand between the quotes of a Milvus filter."""
    return value.replace("\\", "\\\\").replace('"', '\\"')
