"""The engine's one chunker (I-9 rule 29), ported from the Mac app's
desktop-app/src/search/chunker.ts so both sides cut a text the same way:
about 2000 characters (granite's 512-token cut), paragraph-packed, no
overlap, whole when it fits; a markdown note is cut at its headings first.

A chunk's id is (item id, chunk number): `chunk_id(item, n)`. The parameters
are stored with every index (PARAMS) and pinned with the model revision; on
the Mac a change is a re-embed, never a mix.
"""
import math
import re
import struct
from dataclasses import dataclass

CHUNK_CHARS = 2000
NOTE_WHOLE_CHARS = 2000
PARAMS = {"chunker": "paragraph-pack/v1", "chunk_chars": CHUNK_CHARS, "note_whole_chars": NOTE_WHOLE_CHARS,
          "overlap": 0}

# JavaScript's whitespace (\s and String.prototype.trim), which Python's differs from at the edges.
_JS_SPACE = ("\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
             "\u2028\u2029\u202f\u205f\u3000\ufeff")
_S = "[" + re.escape(_JS_SPACE) + "]"
_PARAGRAPH_BREAK = re.compile(r"\n" + _S + r"*\n")
_FENCE = re.compile(r"^" + _S + r"*(```|~~~)")
_HEADING = re.compile(r"^#{1,6}" + _S)


@dataclass(frozen=True)
class TextChunk:
    text: str
    tokens: int


def _trim(text: str) -> str:
    return text.strip(_JS_SPACE)


def _units(text: str) -> str:
    """The text as UTF-16 code units, one per character, so lengths and cuts
    are JavaScript's (an emoji counts two)."""
    data = text.encode("utf-16-le", "surrogatepass")
    return "".join(map(chr, struct.unpack(f"<{len(data) // 2}H", data)))


def _text(units: str) -> str:
    return units.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def estimate_tokens(text: str) -> int:
    """A rough count for budgets and display; the model's tokenizer is the truth."""
    return math.ceil(len(_units(text)) / 4)


def chunk_id(item_id: str, number: int) -> str:
    return f"{item_id}#{number}"


def _piece(units: str) -> TextChunk:
    return TextChunk(_text(units), math.ceil(len(units) / 4))


def _cut_long(text: str, limit: int) -> list[str]:
    out = []
    rest = text
    while len(rest) > limit:
        at = rest.rfind("\n", 0, limit + 1)
        if at < limit / 2:
            at = rest.rfind(" ", 0, limit + 1)
        if at < limit / 2:
            at = limit
        out.append(_trim(rest[:at]))
        rest = _trim(rest[at:])
    if rest:
        out.append(rest)
    return [part for part in out if part]


def _pack(parts: list[str], limit: int) -> list[str]:
    out = []
    current = ""
    for part in parts:
        if len(part) > limit:
            if current:
                out.append(current)
            current = ""
            out.extend(_cut_long(part, limit))
            continue
        joined = f"{current}\n\n{part}" if current else part
        if len(joined) > limit:
            out.append(current)
            current = part
        else:
            current = joined
    if current:
        out.append(current)
    return out


def _paragraphs(text: str) -> list[str]:
    return [p for p in (_trim(p) for p in _PARAGRAPH_BREAK.split(text)) if p]


def chunk_turn(text: str, limit: int = CHUNK_CHARS) -> list[TextChunk]:
    """A turn or a message: whole when it fits, else its paragraphs packed up to the limit."""
    trimmed = _trim(_units(text))
    if not trimmed:
        return []
    if len(trimmed) <= limit:
        return [_piece(trimmed)]
    return [_piece(p) for p in _pack(_paragraphs(trimmed), limit)]


def _sections(text: str) -> list[str]:
    out = []
    current: list[str] = []
    in_fence = False
    for line in text.split("\n"):
        if _FENCE.match(line):
            in_fence = not in_fence
        if not in_fence and _HEADING.match(line) and _trim("\n".join(current)):
            out.append(_trim("\n".join(current)))
            current = []
        current.append(line)
    if _trim("\n".join(current)):
        out.append(_trim("\n".join(current)))
    return out


def chunk_note(text: str, whole: int = NOTE_WHOLE_CHARS, limit: int = CHUNK_CHARS) -> list[TextChunk]:
    """A note: whole up to the note limit, else by heading, and a long section by its paragraphs."""
    trimmed = _trim(_units(text))
    if not trimmed:
        return []
    if len(trimmed) <= whole:
        return [_piece(trimmed)]
    out = []
    for section in _sections(trimmed):
        out.extend([section] if len(section) <= limit else _pack(_paragraphs(section), limit))
    return [_piece(p) for p in out]


def chunk_item(item_id: str, text: str, kind: str = "turn") -> list[dict]:
    """An item's chunks with their ids: [{"id", "item_id", "chunk", "text", "tokens"}]."""
    pieces = chunk_note(text) if kind == "note" else chunk_turn(text)
    return [{"id": chunk_id(item_id, n), "item_id": item_id, "chunk": n, "text": p.text, "tokens": p.tokens}
            for n, p in enumerate(pieces)]
