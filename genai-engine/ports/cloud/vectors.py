"""How the customers' items lie in the shared `{type}_{model}` collections of a
Zilliz cluster (encoding_library.utils.vector_db), for the deletions of
hosts/cloud/routes/vector_deletions.py.

A part's rows live in the instructions collections, and the row says which of
the two it is: a part's `instruction_key` is empty and its `part_key`, a
dynamic field, names the part. A `parts_{model}` collection is an earlier one:
none is made any more, and its rows are still deleted.
"""
from typing import Optional

INSTRUCTIONS = "instructions"
PARTS = "parts"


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
