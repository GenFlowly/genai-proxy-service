"""Text as Postgres can store it, in a text column or in jsonb. A model's reply, a tool's result or a program's output
(a binary file, a command's bytes) may have characters that it refuses, and with them the whole statement."""
import json
import re

_REFUSED = re.compile("[\x00\ud800-\udfff]")
_MAY_BE_REFUSED = re.compile(r"\\u(?:0000|[dD][89a-fA-F])")


def storable(value):
    """The value with each NUL and each half of a surrogate pair in its texts replaced by U+FFFD."""
    if isinstance(value, str):
        return _REFUSED.sub("\ufffd", value)
    if isinstance(value, dict):
        return {storable(k): storable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [storable(v) for v in value]
    return value


def storable_json(text: str) -> str:
    """The same for a value that json.dumps wrote."""
    return json.dumps(storable(json.loads(text))) if _MAY_BE_REFUSED.search(text) else text
