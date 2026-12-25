"""The record of a replayed past reply: what it cited, made and ran.

A past reply's [n] markers point at a source list the model no longer sees,
and the model can't tell what it already searched for or which files it
produced. A short block built from what the proxy stored for that reply (its
source list, the files its tools produced, the tool calls in its activity
log), and no model call, therefore leads the user turn that follows the reply
in the history, marked as the app's note. It never ends the reply itself: a
model shown its own turn ending with the block writes the block again in
place of its reference lines (UA-664). Same input, same text: the block is
part of the replayed turn, which must stay byte-stable for the prompt cache
over the history. Bounded so a reply with many sources adds at most about
200 tokens.
"""

# Tools whose calls are bookkeeping (the plan, scratch files), not lookups
# the model could want to remember having made.
_SCRATCH_TOOLS = frozenset({"write_todos", "fs_write", "fs_read", "fs_list"})

# The whole block stays near 200 tokens; sources get what the files and tools
# lines leave.
_MAX_CHARS = 800
_MAX_TOOLS_CHARS = 140
_MAX_FILES_CHARS = 90
# The title is what the model names a source by; the url only tells pages apart.
_TITLE_CHARS = 90
_URL_CHARS = 48
_QUERY_CHARS = 50
_NAME_CHARS = 50

_OPEN = "<reply_record>"
_NOTE = "(Added by the app, not written by the user: what the previous reply cited, made and ran.)"
_CLOSE = "</reply_record>"

_ORIGIN_NOTES = {"knowledge": "knowledge base", "attachment": "attachment", "training": "own knowledge"}


def _cut(text, limit: int) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _short_url(url) -> str:
    """The url without its scheme and "www.": enough to tell pages apart."""
    url = str(url or "").strip()
    for prefix in ("https://", "http://"):
        if url.startswith(prefix):
            url = url[len(prefix):]
            break
    return _cut(url.removeprefix("www."), _URL_CHARS)


def _source_line(source: dict) -> str | None:
    index = source.get("index")
    if not isinstance(index, int):
        return None
    title = _cut(source.get("title"), _TITLE_CHARS)
    url = _short_url(source.get("url"))
    if url:
        return f"[{index}] {title} — {url}" if title else f"[{index}] {url}"
    note = _ORIGIN_NOTES.get(source.get("origin") or "")
    if not title:
        return f"[{index}] ({note})" if note else None
    return f"[{index}] {title} ({note})" if note else f"[{index}] {title}"


def _joined_within(items: list[str], label: str, limit: int) -> str:
    """`label` and as many items as fit in `limit` chars, then how many more."""
    line = ""
    for i, item in enumerate(items):
        candidate = f"{line}, {item}" if line else f"{label}{item}"
        more = len(items) - i - 1
        tail = f" (+{more} more)" if more else ""
        if len(candidate) + len(tail) > limit and line:
            return f"{line} (+{len(items) - i} more)"
        line = candidate
    return line


def _tools_line(tools: list) -> str:
    seen: list[str] = []
    for call in tools or []:
        if not isinstance(call, dict):
            continue
        name = str(call.get("name") or "").strip()
        if not name or name in _SCRATCH_TOOLS:
            continue
        query = _cut(call.get("query"), _QUERY_CHARS)
        entry = f'{name} "{query}"' if query else name
        if entry not in seen:
            seen.append(entry)
    return _joined_within(seen, "Tools run: ", _MAX_TOOLS_CHARS) if seen else ""


def _files_line(file_names: list) -> str:
    names = [_cut(n, _NAME_CHARS) for n in file_names or [] if str(n or "").strip()]
    return _joined_within(names, "Files produced: ", _MAX_FILES_CHARS) if names else ""


def render_reply_footer(turn: dict) -> str:
    """The record of one replayed assistant turn ("" when it cited, made and
    ran nothing): its sources by number, then its files, then its tools."""
    sources = [line for line in (_source_line(s) for s in turn.get("sources") or [] if isinstance(s, dict)) if line]
    files = _files_line(turn.get("file_names"))
    tools = _tools_line(turn.get("tools_run"))
    if not (sources or files or tools):
        return ""

    tail = [line for line in (files, tools) if line]
    fixed = len(_OPEN) + len(_NOTE) + len(_CLOSE) + sum(len(line) + 1 for line in tail) + 2
    lines = [_OPEN, _NOTE]
    if sources:
        lines.append("Sources cited:")
        room = _MAX_CHARS - fixed - len(lines[-1]) - 1
        for i, line in enumerate(sources):
            more = len(sources) - i
            # Keep room for the "+N more" line whenever entries remain after this one.
            reserve = len(f"(+{more - 1} more)") + 1 if more > 1 else 0
            if len(line) + 1 + reserve > room:
                lines.append(f"(+{more} more)")
                break
            lines.append(line)
            room -= len(line) + 1
    lines.extend(tail)
    lines.append(_CLOSE)
    return "\n".join(lines)


def with_reply_record(content: str, record: str) -> str:
    """A user turn's text led by the record of the reply before it."""
    if not record:
        return content
    return f"{record}\n\n{content}" if content else record
