"""What an item's document and result are, for every record store.

A row is a plain mapping in the cloud tables' attribute names (a DynamoDB
item, or the JSON body the Mac keeps of the same row). Each kind has one
composition here, so a store only finds rows:

* conversation: one document per exchange, keyed by the assistant message id,
  its parent the conversation id, its scope the conversation's space. A short
  one is found by its words only (WORDS_ONLY).
* memory: the row. instruction, part: the row of the latest version.

A document's meta holds the item's ids and INDEXED_FIELDS: the columns a
vector row carries beside the text, as they were when the item was indexed.
They are the index's own. A result is titled from the row as it is now and
never shows them, and a change of one alone is not a new version.

Lengths and caps count UTF-16 code units, as the proxy that wrote the first
index did.
"""
import datetime
import re
import unicodedata
from decimal import Decimal
from typing import Any, Mapping, Optional, Sequence

from encoding_library.core.types import WORDS_ONLY, Doc, Hit, Item

KIND_CONVERSATION = "conversation"
KIND_MEMORY = "memory"
KIND_INSTRUCTION = "instruction"
KIND_PART = "part"
KINDS = (KIND_CONVERSATION, KIND_MEMORY, KIND_INSTRUCTION, KIND_PART)

# Each side of an exchange is cut to this many UTF-16 units before the two are joined.
MAX_SIDE_UNITS = 30_000
# An exchange whose two sides, trimmed, hold fewer units than this ("ok", "thanks") says too little to be found by its
# meaning: it is found by its words only.
MIN_EMBEDDED_UNITS = 20
MEMORY_KEY_PREFIX = "MEM#"
PROFILE_PLACEMENT = "PROFILE"
MEMORY_KINDS = ("CORE", "EPISODIC")
DEFAULT_MEMORY_KIND = "EPISODIC"
SPACE_CHAT = "chat"
SPACE_BUILD = "build"
ROLE_ASSISTANT = "assistant"
ROLE_USER = "user"

INDEXED_FIELDS = ("title", "client", "category")
# The `client` of a kind whose row does not say which app wrote it; UNNAMED_CLIENT for a reply whose row says none.
CLIENT_OF_KIND = {KIND_MEMORY: "memory", KIND_INSTRUCTION: "instruction", KIND_PART: "part"}
UNNAMED_CLIENT = "web"

_ASTRAL = re.compile("[\U00010000-\U0010ffff]")
_KOTLIN_SPACE_CONTROLS = "\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f"
_INSTANT = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*([Zz]|[+-]\d{2}(?::?\d{2})?)?$")
_EPOCH = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)


# --- text ----------------------------------------------------------------------

def utf16_units(text: str) -> int:
    return len(text) + len(_ASTRAL.findall(text))


def take_units(text: str, units: int) -> str:
    """The longest prefix of at most `units` UTF-16 units. A character that
    would be cut in half is left out whole."""
    head = text[:units]
    if not _ASTRAL.search(head):
        return head
    used = 0
    for index, char in enumerate(head):
        used += 2 if ord(char) > 0xFFFF else 1
        if used > units:
            return head[:index]
    return head


def _is_space(char: str) -> bool:
    return char in _KOTLIN_SPACE_CONTROLS or unicodedata.category(char) in ("Zs", "Zl", "Zp")


def trimmed(text: str) -> str:
    """Without leading and trailing whitespace, by the proxy's definition of it."""
    start, end = 0, len(text)
    while start < end and _is_space(text[start]):
        start += 1
    while end > start and _is_space(text[end - 1]):
        end -= 1
    return text[start:end]


def _blank(value) -> bool:
    return not isinstance(value, str) or not trimmed(value)


def _text(value) -> str:
    return value if isinstance(value, str) else ""


def exchange_text(user_text: str, assistant_text: str) -> str:
    return f"User: {take_units(user_text, MAX_SIDE_UNITS)}\nAssistant: {take_units(assistant_text, MAX_SIDE_UNITS)}"


def exchange_embedded(user_text: str, assistant_text: str) -> bool:
    return utf16_units(trimmed(user_text)) + utf16_units(trimmed(assistant_text)) >= MIN_EMBEDDED_UNITS


def instruction_text(name, instructions: str, category, tags) -> str:
    """The name, category and tags as a header above the instruction's text."""
    header_parts = [_text(name)]
    if category:
        header_parts.append(str(category))
    if tags:
        header_parts.append(", ".join(str(tag) for tag in tags))
    header = "\n".join(part for part in header_parts if part)
    return f"{header}\n\n{instructions}" if header else instructions


def part_text(name, text: str) -> str:
    return f"{name}\n\n{text}" if name else text


# --- times and numbers -----------------------------------------------------------

def _instant(value) -> Optional[datetime.datetime]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float, Decimal)):
        try:
            return _EPOCH + datetime.timedelta(milliseconds=int(value))
        except (OverflowError, ValueError):
            return None
    if not isinstance(value, str):
        return None
    match = _INSTANT.match(value.strip())
    if match is None:
        return None
    year, month, day, hour, minute, second, fraction, zone = match.groups()
    offset = datetime.timedelta(0)
    if zone and zone not in ("Z", "z"):
        digits = zone[1:].replace(":", "")
        offset = datetime.timedelta(hours=int(digits[:2]), minutes=int(digits[2:] or 0))
        if zone[0] == "-":
            offset = -offset
    try:
        local = datetime.datetime(int(year), int(month), int(day), int(hour), int(minute), int(second or 0),
                                  int((fraction or "0").ljust(6, "0")[:6]), tzinfo=datetime.timezone.utc)
    except ValueError:
        return None
    return local - offset


def epoch_ms(value) -> int:
    """An ISO-8601 instant (or epoch milliseconds) as epoch milliseconds; 0 when it is neither."""
    instant = _instant(value)
    if instant is None:
        return 0
    delta = instant - _EPOCH
    return delta.days * 86_400_000 + delta.seconds * 1000 + delta.microseconds // 1000


def iso_utc(value) -> Optional[str]:
    """The instant as ISO-8601 UTC. A string already in UTC with a Z is returned as stored."""
    instant = _instant(value)
    if instant is None:
        return None
    if isinstance(value, str) and value.strip()[-1:] in ("Z", "z"):
        return value.strip()
    return instant.isoformat(timespec="microseconds" if instant.microsecond % 1000 else "milliseconds").replace("+00:00", "Z")


def as_int(value, default: Optional[int] = None) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, int):
        return value
    try:
        number = Decimal(str(value).strip())
    except (ArithmeticError, ValueError):
        return default
    return int(number) if number.is_finite() and number == number.to_integral_value() else default


def updated_ms(row: Mapping[str, Any]) -> int:
    """When the row last changed: the version of an item without a version number."""
    return epoch_ms(row.get("updatedAt")) or epoch_ms(row.get("createdAt"))


# --- rows ------------------------------------------------------------------------

def deleted(row: Mapping[str, Any]) -> bool:
    return bool(row.get("is_delete") or row.get("deletedAt") or row.get("archivedAt") or row.get("archived"))


def space_of(conversation: Mapping[str, Any]) -> str:
    """Only a build row names its space; every other row is chat."""
    return SPACE_BUILD if str(conversation.get("space") or "").lower() == SPACE_BUILD else SPACE_CHAT


def memory_label(row: Mapping[str, Any]) -> str:
    """The memory's category, else its kind in lower case: where its first
    placement puts it (Profile before projects, projects by id)."""
    category = row.get("category")
    if isinstance(category, str):
        return category
    placements = row.get("placements")
    kind = None
    if isinstance(placements, Mapping):
        valid = {str(k): v for k, v in placements.items() if v in MEMORY_KINDS}
        if valid:
            kind = valid[PROFILE_PLACEMENT] if PROFILE_PLACEMENT in valid else valid[min(k for k in valid)]
    if kind is None:
        kind = row.get("kind") if row.get("kind") in MEMORY_KINDS else DEFAULT_MEMORY_KIND
    return kind.lower()


def _indexed(kind: str, title: str, category=None) -> dict:
    fields = {"title": title, "client": CLIENT_OF_KIND[kind]}
    if isinstance(category, str) and category:
        fields["category"] = category
    return fields


def _title(value) -> Optional[str]:
    return value if isinstance(value, str) and not _blank(value) else None


# --- documents -------------------------------------------------------------------

def conversation_doc(partition: str, conversation: Optional[Mapping[str, Any]], assistant: Optional[Mapping[str, Any]],
                     user: Optional[Mapping[str, Any]]) -> Optional[Doc]:
    """The exchange that ends in `assistant`, a message of `conversation`
    (the partition's own row); `user` is the message it answers, when there
    is one. None for a reply that is not an assistant's, a test run's, a
    deleted or archived conversation's, and for an exchange without a word. An
    exchange is indexed without a title: the conversation's may change."""
    if conversation is None or assistant is None or deleted(conversation) or deleted(assistant):
        return None
    conversation_id, message_id = conversation.get("conversationId"), assistant.get("messageId")
    if not conversation_id or not message_id or assistant.get("conversationId") != conversation_id:
        return None
    if assistant.get("role") != ROLE_ASSISTANT or assistant.get("testRun"):
        return None
    if user is not None and (user.get("conversationId") != conversation_id or deleted(user)):
        user = None
    user_text, assistant_text = _text((user or {}).get("text")), _text(assistant.get("text"))
    if _blank(user_text) and _blank(assistant_text):
        return None
    return _exchange(partition, conversation, assistant, user_text, assistant_text,
                     max(updated_ms(assistant), updated_ms(user or {})))


def question_doc(partition: str, conversation: Optional[Mapping[str, Any]],
                 user: Optional[Mapping[str, Any]]) -> Optional[Doc]:
    """A message of the user's that no reply answers, as an exchange with one
    side, keyed by its own id. Whether it is answered is the caller's to know."""
    if conversation is None or user is None or deleted(conversation) or deleted(user):
        return None
    if user.get("role") != ROLE_USER or user.get("testRun") or not user.get("messageId"):
        return None
    if not conversation.get("conversationId") or user.get("conversationId") != conversation["conversationId"]:
        return None
    if _blank(user.get("text")):
        return None
    return _exchange(partition, conversation, user, user["text"], "", updated_ms(user))


def _exchange(partition: str, conversation: Mapping[str, Any], message: Mapping[str, Any], user_text: str,
              assistant_text: str, version: int) -> Doc:
    """The exchange under the id of `message`."""
    conversation_id, message_id = conversation["conversationId"], message["messageId"]
    meta = {"conversationId": conversation_id, "messageId": message_id, "title": "",
            "client": UNNAMED_CLIENT if _blank(message.get("client")) else message["client"]}
    if not exchange_embedded(user_text, assistant_text):
        meta[WORDS_ONLY] = True
    return Doc(partition=partition, kind=KIND_CONVERSATION, key=message_id, text=exchange_text(user_text, assistant_text),
               version=version, created_at=iso_utc(message.get("createdAt")), scope=space_of(conversation),
               parent=conversation_id, meta=meta)


def memory_doc(partition: str, row: Optional[Mapping[str, Any]]) -> Optional[Doc]:
    if row is None or deleted(row):
        return None
    memory_id = row.get("memoryId")
    if not isinstance(memory_id, str) or not memory_id.startswith(MEMORY_KEY_PREFIX) or _blank(row.get("text")):
        return None
    return Doc(partition=partition, kind=KIND_MEMORY, key=memory_id, text=row["text"],
               version=max(1, as_int(row.get("version"), 1)), created_at=iso_utc(row.get("createdAt")),
               meta={"memoryId": memory_id, **_indexed(KIND_MEMORY, f"[memory] {memory_label(row)}")})


def _tags(value) -> Sequence[str]:
    if isinstance(value, (set, frozenset)):
        return sorted(str(tag) for tag in value)
    return [str(tag) for tag in value] if isinstance(value, (list, tuple)) else []


def instruction_doc(partition: str, row: Optional[Mapping[str, Any]]) -> Optional[Doc]:
    """`row` is the latest version's."""
    if row is None or deleted(row) or not row.get("instructionId") or _blank(row.get("instructions")):
        return None
    return Doc(partition=partition, kind=KIND_INSTRUCTION, key=row["instructionId"],
               text=instruction_text(row.get("name"), row["instructions"], row.get("category"), _tags(row.get("tags"))),
               version=as_int(row.get("version"), 1), created_at=iso_utc(row.get("createdAt")),
               meta={"instructionId": row["instructionId"],
                     **_indexed(KIND_INSTRUCTION, _text(row.get("name")), row.get("category"))})


def part_doc(partition: str, row: Optional[Mapping[str, Any]]) -> Optional[Doc]:
    """`row` is the latest version's."""
    if row is None or deleted(row) or not row.get("partId") or _blank(row.get("text")):
        return None
    return Doc(partition=partition, kind=KIND_PART, key=row["partId"], text=part_text(_text(row.get("name")), row["text"]),
               version=as_int(row.get("version"), 1), created_at=iso_utc(row.get("createdAt")),
               meta={"partId": row["partId"], **_indexed(KIND_PART, _text(row.get("name")))})


# --- results ---------------------------------------------------------------------

def _item(hit: Hit, title: Optional[str], *, snippet: Optional[str] = None, created_at: Optional[str] = None,
          scope: Optional[str] = None, **meta) -> Item:
    carried = {name: value for name, value in hit.meta.items() if name not in INDEXED_FIELDS and name != WORDS_ONLY}
    return Item(partition=hit.ref.partition, kind=hit.ref.kind, key=hit.ref.key, title=title,
                snippet=hit.text if snippet is None else snippet, score=hit.cosine, match=hit.match,
                created_at=hit.created_at or created_at, meta={**carried, **meta}, scope=scope)


def conversation_parent(hit: Hit) -> Optional[str]:
    parent = hit.parent or hit.meta.get("conversationId")
    return parent if isinstance(parent, str) and parent else None


def conversation_item(hit: Hit, conversation: Optional[Mapping[str, Any]]) -> Optional[Item]:
    """`conversation` is the partition's own row of the hit's parent. A hit
    indexed under another space than the conversation's is stale."""
    if conversation is None or deleted(conversation):
        return None
    if hit.scope is not None and hit.scope != space_of(conversation):
        return None
    return _item(hit, _title(conversation.get("title")), scope=space_of(conversation),
                 conversationId=conversation.get("conversationId"), messageId=hit.ref.key)


def memory_item(hit: Hit, row: Optional[Mapping[str, Any]]) -> Optional[Item]:
    """The title is the memory's text as it is now; the snippet says what kind of memory it is."""
    if row is None or deleted(row) or not isinstance(row.get("text"), str):
        return None
    return _item(hit, _title(row["text"]), snippet=memory_label(row), created_at=iso_utc(row.get("createdAt")),
                 memoryId=hit.ref.key)


def instruction_item(hit: Hit, row: Optional[Mapping[str, Any]]) -> Optional[Item]:
    if row is None or deleted(row):
        return None
    return _item(hit, _title(row.get("name")), instructionId=hit.ref.key, version=as_int(row.get("version"), 1))


def part_item(hit: Hit, row: Optional[Mapping[str, Any]]) -> Optional[Item]:
    if row is None or deleted(row):
        return None
    return _item(hit, _title(row.get("name")), partId=hit.ref.key, version=as_int(row.get("version"), 1))


def passthrough_item(hit: Hit) -> Item:
    """A hit of a kind with no source row: its title is the one it was
    indexed with, and its meta, which this module did not compose, is kept whole."""
    return Item(partition=hit.ref.partition, kind=hit.ref.kind, key=hit.ref.key, title=_title(hit.meta.get("title")),
                snippet=hit.text, score=hit.cosine, match=hit.match, created_at=hit.created_at, meta=dict(hit.meta),
                scope=hit.scope)
