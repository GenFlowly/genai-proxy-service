"""Keys as graph.tool_credentials gives them, for tests that stand in for it."""
from graph_tools.providers.keys import StoredKey


def stored(values_by_ref: dict, *addresses: str) -> dict:
    """{ref: key}, each for `addresses`; for any address when none is given."""
    return {ref: StoredKey(ref, values, addresses or None) for ref, values in values_by_ref.items()}
