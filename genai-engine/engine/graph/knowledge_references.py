"""Citations from the model's own knowledge, turned into sources.

A model citing something it remembers (no tool result behind it) marks it
inline as [n] like any other citation and ends its answer with one line per
such citation, `[n]: reference` (the rule in llm_node). The streamed answer
must never show that list: the apps render it from the turn's sources, marked
as training knowledge. ReferenceTail sits on the answer stream, holds back
anything that could be the start of the list, and lets it go again as soon as
ordinary text follows. Whatever is still held when the answer ends is the
list itself.

A model may also copy the app's own <reply_record> block (graph/reply_footer.py)
into its answer, naming its sources as `[n] title (own knowledge)` lines. The
block never streams either: its own-knowledge lines become training sources
and the rest of it is dropped, whether the model closed the block or not.
"""
import re
from typing import Iterable

# `[4]: Madrian & Shea, ...`, `- [4] Madrian ...`, `\[4\] ...` (escaped brackets).
_REFERENCE_LINE = re.compile(r"\s*(?:[-*+]\s+)?\\?\[(\d{1,3})\\?\](:?)[ \t]+(\S.*?)\s*")
_REFERENCE_START = re.compile(r"\s*(?:[-*+]\s+)?\\?\[\d{1,3}\\?\]")
# What an unfinished line looks like before its marker is complete: "", "- ", "[", "\\[1".
_PARTIAL_START = re.compile(r"\s*(?:[-*+]\s*)?\\?(?:\[\d{0,3}\\?)?")
# A rule still being written: "--", "**".
_PARTIAL_RULE = re.compile(r"\s*(?:-{1,2}|\*{1,2}|_{1,2})")
_RULE = re.compile(r"\s*(?:-{3,}|\*{3,}|_{3,})\s*")
_HEADINGS = ("sources", "references", "citations", "bibliography", "works cited")
_MARKER = re.compile(r"\\?\[(\d{1,3})\\?\]")
_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_EMPHASIS = re.compile(r"\*\*|__|\*|`|(?<!\w)_|_(?!\w)")

_RECORD_OPEN = "<reply_record>"
_RECORD_CLOSE = "</reply_record>"
# A copied record, closed or cut off by the end of the answer, with the blank
# line that followed it.
_RECORD_SPAN = re.compile(
    r"[ \t]*<reply_record>(?:.*?</reply_record>[ \t]*(?:\n[ \t]*){0,2}|.*\Z)", re.DOTALL
)
_OWN_KNOWLEDGE = re.compile(r"(.*\S)\s*\(own knowledge\)\s*")


def _heading_words(line: str) -> str:
    return line.strip().strip("#*_: \t").lower()


def _is_heading(line: str) -> bool:
    return _heading_words(line) in _HEADINGS


def _is_block_line(line: str) -> bool:
    return (
        not line.strip()
        or _is_heading(line)
        or _RULE.fullmatch(line) is not None
        or _REFERENCE_LINE.fullmatch(line) is not None
        or line.strip() in (_RECORD_OPEN, _RECORD_CLOSE)
    )


def _could_become_block_line(line: str) -> bool:
    if _REFERENCE_START.match(line) or _PARTIAL_START.fullmatch(line):
        return True
    if _PARTIAL_RULE.fullmatch(line) or _RULE.fullmatch(line):
        return True
    stripped = line.strip()
    if stripped and _RECORD_OPEN.startswith(stripped):
        return True
    words = _heading_words(line)
    return any(heading.startswith(words) for heading in _HEADINGS)


def _in_open_record(lines: list[str]) -> bool:
    """Whether `lines` end inside a <reply_record> the model has not closed."""
    inside = False
    for line in lines:
        stripped = line.strip()
        if stripped == _RECORD_OPEN:
            inside = True
        elif stripped == _RECORD_CLOSE:
            inside = False
    return inside


def _plain(reference: str) -> str:
    return _EMPHASIS.sub("", _LINK.sub(r"\1", reference)).strip()


def _own_knowledge_lines(record: str) -> dict[int, str]:
    """The `[n] title (own knowledge)` lines of a copied record, by number. A
    page or document named there is not the model's to cite again: it would
    come back without the url or kind that makes it one."""
    found: dict[int, str] = {}
    for line in record.split("\n"):
        match = _REFERENCE_LINE.fullmatch(line)
        own = _OWN_KNOWLEDGE.fullmatch(match.group(3)) if match else None
        if own and int(match.group(1)) not in found:
            found[int(match.group(1))] = _plain(own.group(1))
    return found


class ReferenceTail:
    """Holds back a possible reference list at the end of a streamed answer."""

    def __init__(self) -> None:
        self._held = ""
        # Whether the held text begins a line. Text released mid-line leaves
        # the rest of its line behind, and a rest that happens to start with
        # "[4] " is still prose, not a reference.
        self._at_line_start = True
        self._released: list[str] = []
        self._copied: dict[int, str] = {}

    def _without_records(self, text: str) -> str:
        """`text` without any copied <reply_record> block, whose own-knowledge
        lines are kept for the answer's sources."""
        def take(match: re.Match) -> str:
            for index, title in _own_knowledge_lines(match.group(0)).items():
                self._copied.setdefault(index, title)
            return ""
        return _RECORD_SPAN.sub(take, text)

    def feed(self, text: str) -> str:
        """The part of `text` (plus anything held) that can be streamed now."""
        self._held += text
        lines = self._held.split("\n")

        def whole(index: int) -> bool:
            return index > 0 or self._at_line_start

        keep = len(lines) - 1
        if not (whole(keep) and (_could_become_block_line(lines[keep]) or _in_open_record(lines[:keep]))):
            keep = len(lines)
        else:
            while keep > 0 and whole(keep - 1) and (
                _is_block_line(lines[keep - 1]) or _in_open_record(lines[:keep - 1])
            ):
                keep -= 1
        released = "\n".join(lines[:keep])
        if keep < len(lines) and keep > 0:
            released += "\n"
        self._held = self._held[len(released):]
        if released:
            self._at_line_start = released.endswith("\n")
        released = self._without_records(released)
        if released:
            self._released.append(released)
        return released

    def reset(self) -> None:
        """A tool-call round ended: its text was a preamble, so start over."""
        self._held = ""
        self._at_line_start = True
        self._released.clear()
        self._copied.clear()

    def finish(self, taken: Iterable[int] = ()) -> tuple[str, list[dict]]:
        """At the end of the answer: (text still to stream, training sources).

        The held lines count as a reference list only when they hold at least
        one reference and either all take the asked-for `[n]: reference` form,
        sit under a Sources/References heading, cite a number the answer's
        text uses, or came with a copied record. Otherwise they were ordinary
        text and stream as they are, less any copied record. A number in
        `taken` already belongs to a tool's source, which wins.
        """
        held, self._held = self._held, ""
        held = self._without_records(held)
        lines = held.split("\n")
        references: dict[int, str] = {}
        asked_for_form = True
        for line in lines:
            match = _REFERENCE_LINE.fullmatch(line)
            if not match:
                continue
            asked_for_form = asked_for_form and match.group(2) == ":"
            if int(match.group(1)) not in references:
                references[int(match.group(1))] = _plain(match.group(3))
        copied = bool(self._copied)
        for index, title in self._copied.items():
            references.setdefault(index, title)
        self._copied.clear()
        cited = {int(n) for n in _MARKER.findall("".join(self._released))}
        is_list = bool(references) and (
            asked_for_form
            or copied
            or any(_is_heading(line) for line in lines)
            or bool(cited & references.keys())
        )
        if not is_list:
            return held, []
        taken = set(taken)
        return "", [
            {"index": index, "title": title, "url": "", "origin": "training"}
            for index, title in sorted(references.items())
            if index not in taken and title
        ]
