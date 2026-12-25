"""Route step: sends the run down the first path whose rule holds, else down Otherwise.

A ROUTE node's config:
  {"paths": [{"id": "approved", "key": "verdict", "op": "is", "value": "approved"},
             {"id": "path_2", "key": "evidence", "op": "is_empty"}]}

Paths are checked in order. A path's `id` is a route label of the step's one
conditional edge, {"condition_type": "rules", "routes": {"approved": ...,
"__default__": ...}}, where "__default__" is Otherwise. `key` names a value
the way templates do: a state or scratch key, dotted into fields
("claims.claim" reads the `claim` of every claim in the list).

The step makes no model call. It writes the chosen path id (or "__default__")
to scratch "route:<id>", and the edge's router reads it there. A rule that
can't be checked (an unknown op, a key the run hasn't written, a value that
isn't a number for greater_than / less_than) doesn't hold.
"""
import json
import logging

logger = logging.getLogger(__name__)

ROUTE = "ROUTE"
# The condition_type of a Route step's edge.
RULES = "rules"
DEFAULT = "__default__"
_MISSING = object()


def result_key(route_id: str) -> str:
    return f"route:{route_id}"


def resolve(key: str, state: dict):
    """The value `key` names in `state`, or _MISSING when its first part is in
    neither the state nor its scratch."""
    head, *fields = key.split(".")
    if head in state:
        value = state[head]
    else:
        scratch = state.get("scratch") or {}
        if head not in scratch:
            return _MISSING
        value = scratch[head]
    for field in fields:
        if isinstance(value, dict):
            value = value.get(field)
        elif isinstance(value, list):
            value = [item.get(field) for item in value if isinstance(item, dict)]
        else:
            value = None
    return value


def _empty(value) -> bool:
    if value is None or value is False:
        return True
    if isinstance(value, str):
        return not value.strip()
    return isinstance(value, (list, dict)) and not value


def _text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        text = "true" if value else "false"
    elif isinstance(value, (list, dict)):
        try:
            text = json.dumps(value, separators=(",", ":"), ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(value)
    else:
        text = str(value)
    return text.strip().lower()


def _number(value):
    if isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError, OverflowError):
        return None


def _is(value, wanted) -> bool:
    wanted = _text(wanted)
    if isinstance(value, list):
        return any(_text(item) == wanted for item in value)
    return _text(value) == wanted


def _contains(value, wanted) -> bool:
    wanted = _text(wanted)
    if isinstance(value, list):
        return any(wanted in _text(item) for item in value)
    return wanted in _text(value)


def _compare(value, wanted, greater: bool) -> bool:
    a, b = _number(value), _number(wanted)
    if a is None or b is None:
        return False
    return a > b if greater else a < b


_OPS = {
    "is": _is,
    "is_not": lambda v, w: not _is(v, w),
    "contains": _contains,
    "not_contains": lambda v, w: not _contains(v, w),
    "is_empty": lambda v, w: _empty(v),
    "is_not_empty": lambda v, w: not _empty(v),
    "greater_than": lambda v, w: _compare(v, w, greater=True),
    "less_than": lambda v, w: _compare(v, w, greater=False),
}


def holds(rule: dict, state: dict) -> bool:
    key, op = rule.get("key"), rule.get("op")
    if not isinstance(key, str) or not key.strip() or not isinstance(op, str) or op not in _OPS:
        return False
    value = resolve(key.strip(), state)
    if value is _MISSING:
        return False
    return _OPS[op](value, rule.get("value"))


def choose(paths: list, state: dict) -> str:
    """The id of the first path whose rule holds, else DEFAULT."""
    for path in paths:
        if path.get("id") and holds(path, state):
            return str(path["id"])
    return DEFAULT


def target(routes: dict, path):
    """Where `path` goes on the step's edge: its route, else Otherwise, else
    the first route; None when the step has no routes."""
    if not routes:
        return None
    return (routes.get(path) if isinstance(path, str) else None) or routes.get(DEFAULT) or next(iter(routes.values()))


def node(route_id: str, paths):
    paths = [p for p in paths if isinstance(p, dict)] if isinstance(paths, list) else []

    async def run(state):
        chosen = choose(paths, state)
        logger.info("Route %s: path %s", route_id, chosen)
        return {"scratch": {result_key(route_id): chosen}}

    run.__name__ = f"route_{route_id.lower()}"
    return run
