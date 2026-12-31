"""How the Zilliz adapters ask a cluster: the filters, their literals, the time
limits, and reads that are longer than one answer.

A `Tenant` is one partition on its cluster. It builds every filter, each of
which starts with the partition's own condition, so nothing that goes through
it reaches another partition's rows. A platform cluster's tenant guard
(encoding_library.utils.vector_db) lets no other filter through; the spelling
is repeated here, since that module needs boto3 to load, and the tests hold
the two equal.

Every request has a time limit, with the repetitions a client makes of it. A
read ends by the deadline there is (core.net.time_limit); what a write takes
goes on past it for no longer than one request may, in all. TimeoutError when
no time is left. The first write of a size makes its collection, index and
all: a request of its own limit, since one cut in between leaves a collection
that cannot be loaded.
"""
import itertools
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator, Mapping, Optional, Sequence

from encoding_library.core.net.time_limit import seconds_for, time_limit

CUSTOMER_ID_FIELD = "customer_id"
CUSTOMER_ID_MAX_LENGTH = 64
ID_FIELD = "id"

# Milvus's own ceiling on the `limit` of a search or a query.
MAX_ROWS = 16384
# Milvus's error code of a collection that exists and is not loaded, which refuses a delete.
NOT_LOADED = 101
# What another process wrote or deleted a moment ago is seen.
STRONG = {"consistency_level": "Strong"}
# What a client does without its cluster.
_LOCAL_CALLS = frozenset({"create_schema", "prepare_index_params"})


def escape_filter_value(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def customer_filter(partition: str, extra: Optional[str] = None) -> str:
    base = f'{CUSTOMER_ID_FIELD} == "{escape_filter_value(partition)}"'
    return f"{base} and ({extra})" if extra else base


def literal(value: Any) -> str:
    """A value as a Milvus string literal. A raw line break or tab inside a
    literal does not parse, so they are written as escapes."""
    escaped = escape_filter_value(str(value)).replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")
    return f'"{escaped}"'


def in_filter(field_name: str, values: Sequence[Any]) -> str:
    return f"{field_name} in [{', '.join(literal(v) for v in values)}]"


def together(*conditions: Optional[str]) -> Optional[str]:
    """The conditions there are, all of them to be met."""
    return " and ".join(condition for condition in conditions if condition) or None


def fit(value: Any, max_bytes: int) -> str:
    """The text cut to a VARCHAR field's size, which Milvus counts in bytes."""
    return str(value or "").encode("utf-8", errors="ignore")[:max_bytes].decode("utf-8", errors="ignore")


def checked_partition(partition: str) -> str:
    """A write under a cut id, or a read without one, would cross tenants."""
    if not isinstance(partition, str) or not partition.strip():
        raise ValueError("a partition is required")
    if len(partition.encode("utf-8")) > CUSTOMER_ID_MAX_LENGTH:
        raise ValueError(f"a partition is at most {CUSTOMER_ID_MAX_LENGTH} bytes")
    return partition


def _size(value: Any) -> int:
    """The characters a value takes in an `in [...]` list, separator included."""
    return len(literal(value)) + 2


def _groups(values: Sequence[Any], max_chars: int) -> Iterator[list[Any]]:
    """`values` cut so that each group's literals fit one `in [...]`."""
    group: list[Any] = []
    chars = 0
    for value in values:
        size = _size(value)
        if group and chars + size > max_chars:
            yield group
            group, chars = [], 0
        group.append(value)
        chars += size
    if group:
        yield group


def _deleted(result: Any) -> int:
    if isinstance(result, Mapping):
        return int(result.get("delete_count", 0) or 0)
    if isinstance(result, (list, tuple)):
        return len(result)
    return int(getattr(result, "delete_count", 0) or 0)


@contextmanager
def _within(seconds: float) -> Iterator[Callable[[], float]]:
    """The time limit of one request, and what is left of it."""
    if seconds <= 0:
        raise TimeoutError("no time left for the vector store")
    end = time.monotonic() + seconds

    def left() -> float:
        return end - time.monotonic()

    with time_limit(left, instead=True):
        yield left


class _InTime:
    """A cluster's client whose requests take no longer than `seconds` allows."""

    def __init__(self, client: Any, seconds: Callable[[str], float]):
        self._client = client
        self._seconds = seconds

    def __getattr__(self, name: str) -> Any:
        if name in _LOCAL_CALLS:
            return getattr(self._client, name)

        def request(*args, **kwargs):
            with _within(self._seconds(name)) as left:
                # A client may connect only now.
                method = getattr(self._client, name)
                return method(*args, **kwargs, timeout=left())

        return request


@dataclass(frozen=True)
class Requests:
    """`client_for(partition)` returns a partition's Milvus client.
    `timeout_seconds` is what one request may take, and what `client_for` may;
    making a collection has `load_wait_seconds` when that is more. A filter
    longer than `max_filter_chars` is sent as several calls. `read_options` go
    with every read."""
    client_for: Callable[[str], Any]
    timeout_seconds: float
    load_wait_seconds: float
    max_filter_chars: int
    read_options: Mapping[str, Any] = field(default_factory=dict)

    def __post_init__(self):
        if self.timeout_seconds <= 0:
            raise ValueError("a request needs some time")

    def open(self, partition: str, *, writes: bool = False) -> "Tenant":
        """The partition on its cluster, for one call of a port."""
        checked_partition(partition)

        def seconds(name: str) -> float:
            most = self.timeout_seconds
            if name == "create_collection":
                most = max(most, self.load_wait_seconds)
            return seconds_for(most, past=most if writes else 0.0)

        with _within(seconds("connect")):
            return Tenant(partition, _InTime(self.client_for(partition), seconds), self)


class Tenant:
    """One partition on its cluster."""

    def __init__(self, partition: str, client: _InTime, requests: Requests):
        self.partition = partition
        self.client = client
        self._requests = requests

    def filters(self, *conditions: tuple[str, Sequence[Any]], rows: Optional[str] = None) -> list[str]:
        """The partition's filters for `field in values` of every condition:
        one, or several when the values do not fit it. A row matches at most
        one. `rows`, a condition of its own, goes into each."""
        return [customer_filter(self.partition, extra) for extra in self.extras(*conditions, rows=rows)]

    def extras(self, *conditions: tuple[str, Sequence[Any]], rows: Optional[str] = None) -> list[Optional[str]]:
        """What `filters` puts beside the partition's own condition."""
        if not conditions:
            return [rows]
        wanted = {name: list(dict.fromkeys(values)) for name, values in conditions}
        sizes = {name: sum(map(_size, values)) for name, values in wanted.items()}
        room = self._requests.max_filter_chars - len(customer_filter(
            self.partition, together(rows, *(in_filter(name, ()) for name in wanted))))
        # The shortest list first: what it leaves of its share goes to the longer ones, which then split less.
        shares = {}
        for left, name in zip(range(len(wanted), 0, -1), sorted(wanted, key=sizes.__getitem__)):
            shares[name] = min(sizes[name], room // left)
            room -= shares[name]
        parts = [[in_filter(name, group) for group in _groups(values, shares[name])] for name, values in wanted.items()]
        return [together(rows, *chosen) for chosen in itertools.product(*parts)]

    def query(self, name: str, expression: str, fields: Sequence[str], *, limit: Optional[int] = MAX_ROWS,
              strong: bool = False) -> list[dict]:
        """`expression` is one of `filters`. No more than MAX_ROWS are answered, whichever they are."""
        options = {**self._requests.read_options, **(STRONG if strong else {})}
        if limit is not None:
            options["limit"] = limit
        return self.client.query(collection_name=name, filter=expression, output_fields=list(fields), **options) or []

    def search(self, name: str, expression: str, vector: Sequence[float], fields: Sequence[str], limit: int,
               params: Mapping[str, Any]) -> Sequence[Mapping]:
        found = self.client.search(collection_name=name, data=[list(vector)], filter=expression, limit=limit,
                                   output_fields=list(fields), search_params=dict(params), **self._requests.read_options)
        return found[0] if found else ()

    def every_row(self, name: str, extra: Optional[str], fields: Sequence[str], *, strong: bool = False) -> Iterator[dict]:
        """Every row of the partition that `extra` lets through, read by ranges
        of the id. A full answer may have left rows out, whichever they are:
        its range is asked for again in two halves."""
        ranges: list[tuple[Optional[str], Optional[str]]] = [(None, None)]
        while ranges:
            low, high = ranges.pop()
            condition = together(extra, None if low is None else f"{ID_FIELD} > {literal(low)}",
                                 None if high is None else f"{ID_FIELD} <= {literal(high)}")
            rows = self.query(name, customer_filter(self.partition, condition), [ID_FIELD, *fields], limit=MAX_ROWS,
                              strong=strong)
            ids = sorted({str(row[ID_FIELD]) for row in rows}) if len(rows) >= MAX_ROWS else []
            if len(ids) < 2:
                yield from rows
                continue
            middle = ids[(len(ids) - 1) // 2]
            ranges += [(middle, high), (low, middle)]

    def delete(self, name: str, expression: str) -> int:
        """Deletes by a filter, once the collection is loaded."""
        return _deleted(self.when_loaded(lambda: self.client.delete(collection_name=name, filter=expression, **STRONG)))

    def when_loaded(self, request: Callable[[], Any]) -> Any:
        """A writer's request, once its collection is loaded: one that another
        writer is creating exists some seconds before it is."""
        deadline = time.monotonic() + seconds_for(self._requests.load_wait_seconds, past=self._requests.timeout_seconds)
        delay = 0.05
        while True:
            try:
                return request()
            except Exception as e:
                if getattr(e, "code", None) != NOT_LOADED or time.monotonic() + delay > deadline:
                    raise
            time.sleep(delay)
            delay = min(2 * delay, 1.0)
