"""DBOS's serializer for durable runs in the cloud: JSON, never pickle (F-21).

DBOS writes every workflow input, step result, message and error into Postgres
and reads them back on recovery. With pickle, anyone who can write one row
(a leaked database password, a SQL injection anywhere on that database) runs
code in the engine on the next recovery. This serializer writes JSON and reads
back only JSON values and the few types below, each rebuilt from data by code
here, never by a name the row supplies:

  * tuple, set, frozenset, bytes, datetime/date/time, Decimal, UUID
  * a str/int Enum member, as its value
  * a pydantic model, as its model_dump(mode="json") (it reads back as a dict)
  * a LangChain message (an LLM step's response), via message_to_dict, its
    vendor metadata (response_metadata, additional_kwargs) as plain data
  * the dataclasses in _DATACLASSES (a tool step's ToolResult)
  * an exception, as persisted_errors.persistable() reduces it: PersistedError
    or one of DBOS's own exceptions, which DBOS reads back on recovery

Anything else is refused when it is written (TypeError), so a value that can't
replay is a failed step at once, not a surprise on recovery.

install() also replaces DBOS's built-in pickle serializer, which DBOS consults
for any row labelled "py_pickle" whatever serializer is configured, with one
that refuses: a row that names it, written before this or planted, is never
unpickled. Rows labelled with any other serializer DBOS doesn't know raise
TypeError ("Serialization ... is not available") without being read.
"""
from __future__ import annotations

import base64
import dataclasses
import datetime
import decimal
import enum
import json
import uuid

from dbos._serialization import Serializer

from graph.persisted_errors import PersistedError, persistable

TAG = "__dbos_t"
NAME = "json_strict_v1"


def _dataclasses() -> dict[str, type]:
    from graph_tools.base import Artifact, Source, ToolResult

    return {f"{cls.__module__}.{cls.__qualname__}": cls for cls in (ToolResult, Artifact, Source)}


_DATACLASSES: dict[str, type] = {}


def _registered_dataclasses() -> dict[str, type]:
    if not _DATACLASSES:
        _DATACLASSES.update(_dataclasses())
    return _DATACLASSES


def _dbos_error_classes():
    from dbos import _error

    return _error, (_error.DBOSException, _error.DBOSBaseException)


def _encode(value):
    if value is None or isinstance(value, (bool, float)):
        return value
    if isinstance(value, enum.Enum):
        if isinstance(value, (str, int)):
            return _encode(value.value)
        raise TypeError(f"{type(value).__name__} is not stored by the durable serializer")
    if isinstance(value, str):
        return str(value)
    if isinstance(value, int):
        return int(value)
    if isinstance(value, list):
        return [_encode(v) for v in value]
    if isinstance(value, tuple) and not hasattr(value, "_fields"):
        return {TAG: "tuple", "v": [_encode(v) for v in value]}
    if isinstance(value, (set, frozenset)):
        return {TAG: "frozenset" if isinstance(value, frozenset) else "set", "v": [_encode(v) for v in value]}
    if isinstance(value, dict):
        if all(isinstance(k, str) for k in value) and TAG not in value:
            return {str(k): _encode(v) for k, v in value.items()}
        return {TAG: "items", "v": [[_encode(k), _encode(v)] for k, v in value.items()]}
    if isinstance(value, (bytes, bytearray)):
        return {TAG: "bytes", "v": base64.b64encode(bytes(value)).decode("ascii")}
    if isinstance(value, datetime.datetime):
        return {TAG: "datetime", "v": value.isoformat()}
    if isinstance(value, datetime.date):
        return {TAG: "date", "v": value.isoformat()}
    if isinstance(value, datetime.time):
        return {TAG: "time", "v": value.isoformat()}
    if isinstance(value, decimal.Decimal):
        return {TAG: "decimal", "v": str(value)}
    if isinstance(value, uuid.UUID):
        return {TAG: "uuid", "v": str(value)}
    if isinstance(value, BaseException):
        return _encode_error(persistable(value))
    lc = _encode_langchain_message(value)
    if lc is not None:
        return lc
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        name = f"{type(value).__module__}.{type(value).__qualname__}"
        if _registered_dataclasses().get(name) is type(value):
            fields = {f.name: _encode(getattr(value, f.name)) for f in dataclasses.fields(value)}
            return {TAG: "dataclass", "cls": name, "v": fields}
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump) and _is_pydantic_model(value):
        return {TAG: "model", "v": _encode(model_dump(mode="json"))}
    raise TypeError(f"{type(value).__module__}.{type(value).__qualname__} is not stored by the durable serializer")


def _is_pydantic_model(value) -> bool:
    try:
        from pydantic import BaseModel
    except ImportError:
        return False
    return isinstance(value, BaseModel)


def _encode_langchain_message(value):
    try:
        from langchain_core.messages import BaseMessage, message_to_dict
    except ImportError:
        return None
    if not isinstance(value, BaseMessage):
        return None
    payload = message_to_dict(value)
    data = payload.get("data") or {}
    for informational in ("response_metadata", "additional_kwargs"):
        if informational in data:
            data[informational] = _as_data(data[informational])
    return {TAG: "lc_message", "v": _encode(payload)}


def _as_data(value):
    """A vendor's metadata on a message as plain data: SDK objects in it (an
    enum, a protobuf or pydantic value) become their JSON form or their text,
    so an informational field can't fail a step's record."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value.value if isinstance(value, enum.Enum) else value
    if isinstance(value, enum.Enum):
        return _as_data(value.value)
    if isinstance(value, dict):
        return {str(k): _as_data(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_as_data(v) for v in value]
    if _is_pydantic_model(value):
        return _as_data(value.model_dump(mode="json"))
    return str(value)


def _encode_error(error: BaseException):
    if isinstance(error, PersistedError):
        return {TAG: "error", "type": error.type_name, "message": error.message}
    module, base = _dbos_error_classes()
    cls = type(error)
    if isinstance(error, base) and getattr(module, cls.__name__, None) is cls:
        reduced = error.__reduce__()
        args = reduced[1] if len(reduced) > 1 else ()
        state = reduced[2] if len(reduced) > 2 and isinstance(reduced[2], dict) else None
        out = {TAG: "dbos_error", "cls": cls.__name__, "args": _encode(list(args))}
        if state:
            out["state"] = _encode(state)
        return out
    return _encode_error(PersistedError(type(error).__name__, ""))


def _decode(value):
    if isinstance(value, list):
        return [_decode(v) for v in value]
    if not isinstance(value, dict):
        return value
    tag = value.get(TAG)
    if tag is None:
        return {k: _decode(v) for k, v in value.items()}
    payload = value.get("v")
    if tag == "tuple":
        return tuple(_decode(v) for v in payload)
    if tag == "set":
        return {_decode(v) for v in payload}
    if tag == "frozenset":
        return frozenset(_decode(v) for v in payload)
    if tag == "items":
        return {_decode(k): _decode(v) for k, v in payload}
    if tag == "bytes":
        return base64.b64decode(payload, validate=True)
    if tag == "datetime":
        return datetime.datetime.fromisoformat(payload)
    if tag == "date":
        return datetime.date.fromisoformat(payload)
    if tag == "time":
        return datetime.time.fromisoformat(payload)
    if tag == "decimal":
        return decimal.Decimal(payload)
    if tag == "uuid":
        return uuid.UUID(payload)
    if tag == "model":
        return _decode(payload)
    if tag == "lc_message":
        from langchain_core.messages import messages_from_dict

        return messages_from_dict([_decode(payload)])[0]
    if tag == "dataclass":
        cls = _registered_dataclasses().get(value.get("cls"))
        if cls is None:
            raise TypeError(f"{value.get('cls')!r} is not a type the durable serializer rebuilds")
        return cls(**{k: _decode(v) for k, v in payload.items()})
    if tag == "error":
        return PersistedError(str(value.get("type") or "Error"), str(value.get("message") or ""))
    if tag == "dbos_error":
        module, base = _dbos_error_classes()
        cls = getattr(module, str(value.get("cls")), None)
        if not (isinstance(cls, type) and issubclass(cls, base)):
            raise TypeError(f"{value.get('cls')!r} is not a DBOS exception")
        error = cls(*_decode(value.get("args") or []))
        state = value.get("state")
        if isinstance(state, dict):
            for key, item in _decode(state).items():
                if isinstance(key, str) and not key.startswith("__"):
                    setattr(error, key, item)
        return error
    raise TypeError(f"{tag!r} is not a type the durable serializer rebuilds")


class StrictJsonSerializer(Serializer):
    """See the module docstring."""

    def serialize(self, data) -> str:
        return json.dumps(_encode(data), ensure_ascii=False, separators=(",", ":"))

    def deserialize(self, serialized_data: str):
        return _decode(json.loads(serialized_data))

    def name(self) -> str:
        return NAME


class UnsafeSerializationError(TypeError):
    """A row asked to be unpickled."""


class _RefusedPickle(Serializer):
    """Stands where DBOS keeps its pickle serializer: keeps the name DBOS routes
    "py_pickle" rows by, and reads or writes nothing."""

    def serialize(self, data) -> str:
        raise UnsafeSerializationError("durable runs never pickle")

    def deserialize(self, serialized_data: str):
        raise UnsafeSerializationError("durable runs never unpickle a row")

    def name(self) -> str:
        return "py_pickle"


def install() -> StrictJsonSerializer:
    """The serializer to hand DBOSConfig, with DBOS's pickle path refused
    process-wide. Call before DBOS() is constructed."""
    from dbos import _serialization

    _serialization.DBOSDefaultSerializer = _RefusedPickle()
    return StrictJsonSerializer()


def checkpoint_serde():
    """LangGraph's checkpoint serializer, strict: a checkpoint blob rebuilds only
    the types on LangGraph's safe list (messages, Send/Interrupt/Command, datetime,
    UUID, ...) and the ones the compiled graph's own state schema declares. Left
    at its default, its msgpack hook imports and calls whatever module and name a
    row holds, so one planted checkpoint_blobs or checkpoint_writes row would run
    code when a run resumes. No pickle fallback, no JSON constructors."""
    from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer

    return JsonPlusSerializer(pickle_fallback=False, allowed_json_modules=None, allowed_msgpack_modules=None)
