"""Scratch filesystem tools: fs_write, fs_read, fs_list.

A per-request working space for the agent loop — notes, intermediate results,
and the spill target for oversized tool outputs (see tool_executor). Backed by
the same artifact store as generated files, under run-scoped keys:

    customers/{customer_id}/agent-fs/{fs_namespace}/{path}

The namespace is one uuid per request, minted by the TOOL_EXECUTOR node and
pinned in the run's scratch state, so it is stable across loop iterations and
across a durable resume, and two concurrent runs can never see each other's
files. Tenant isolation holds by construction: the prefix is built by the host
from ToolContext (customer_id + runtime["fs_prefix"]), never from a model
argument, and paths are validated so no traversal can escape it.

Request-scoped by design (v1): nothing is cleaned up eagerly, and no later
request can address an earlier namespace. Every scratch write carries
SCRATCH_TAGS, and the attachments bucket's lifecycle rule expires objects with
that tag (genai-proxy-server-cdk s3-stack.ts). Nothing records which
conversation a namespace belonged to, so expiry is what removes them.
Cross-conversation persistence is a separate product decision.

Lives in graph/ (not graph_tools/) with the other server-local tools; the
storage backend itself stays the generic ArtifactStore.
"""
import asyncio
import logging
import posixpath
import re
import weakref
from typing import Any, Callable

from graph_tools.base import GraphTool, ToolContext, ToolResult

logger = logging.getLogger(__name__)

# Object tags on every scratch write; the bucket's lifecycle rule matches them.
SCRATCH_TAGS = {"retention": "scratch"}

_MAX_FILE_BYTES = 2_000_000
_DEFAULT_READ_CHARS = 6_000
_MAX_READ_CHARS = 30_000
_PATH_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,80}$")

_NO_NAMESPACE_MSG = (
    "The scratch filesystem is not available in this run. Proceed without it."
)


def safe_path(raw) -> str | None:
    """Normalize a model-supplied path to a safe relative key suffix, or None.

    Rejects traversal ('..'), absolute paths, backslashes, hidden/empty
    segments and characters outside a conservative allowlist — the path is
    about to be appended to a tenant-scoped storage prefix, so anything
    suspicious is refused rather than repaired."""
    if not isinstance(raw, str):
        return None
    path = raw.strip().strip("/")
    if not path or "\\" in path or len(path) > 300:
        return None
    normalized = posixpath.normpath(path)
    if normalized.startswith(("..", "/")):
        return None
    segments = normalized.split("/")
    if len(segments) > 8:
        return None
    for segment in segments:
        if segment.startswith(".") or not _PATH_SEGMENT_RE.match(segment):
            return None
    return normalized


_in_order: "weakref.WeakValueDictionary[tuple[asyncio.AbstractEventLoop, str], asyncio.Lock]" = weakref.WeakValueDictionary()


async def _stored(prefix: str, call: Callable, *args, **kwargs) -> Any:
    """`call(*args, **kwargs)` on the store, in a thread. The calls of one round start together: those of a namespace
    run one after the other, in the order they came, so a later write wins and a read sees the write before it."""
    key = (asyncio.get_running_loop(), prefix)
    turn = _in_order.get(key)
    if turn is None:
        turn = _in_order[key] = asyncio.Lock()
    async with turn:
        return await asyncio.to_thread(call, *args, **kwargs)


def _prefix(context: ToolContext) -> str | None:
    """The run's FS key prefix, or None when the host provided no namespace."""
    return context.runtime.get("fs_prefix") or None


class FsWriteTool(GraphTool):
    name = "fs_write"
    credential_ref = None
    description = (
        "Write (or overwrite) a text file in your private scratch space for "
        "this task. Use it to keep notes, drafts, and intermediate results out "
        "of the conversation, especially anything large you may want to "
        "re-read later. Paths are relative, e.g. 'notes/findings.md'."
    )
    parameters = {
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "Relative file path, e.g. 'notes/plan.md'.",
            },
            "content": {"type": "string", "description": "The full file content."},
        },
        "required": ["path", "content"],
    }

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        prefix = _prefix(context)
        if prefix is None:
            return ToolResult(content=_NO_NAMESPACE_MSG)
        path = safe_path(args.get("path"))
        if path is None:
            return ToolResult(
                content=(
                    "Error: invalid path. Use a short relative path of plain "
                    "segments, e.g. 'notes/findings.md' — no '..', no leading "
                    "'/', no hidden files."
                )
            )
        data = str(args.get("content") or "").encode("utf-8")
        if len(data) > _MAX_FILE_BYTES:
            return ToolResult(
                content=(
                    f"Error: content is {len(data)} bytes; the limit is "
                    f"{_MAX_FILE_BYTES}. Split it across smaller files."
                )
            )
        try:
            await _stored(
                prefix, context.store.put, f"{prefix}{path}", data, "text/plain; charset=utf-8", tags=SCRATCH_TAGS)
        except Exception as e:
            logger.error("fs_write: FAILED for %s — %s", path, e, exc_info=True)
            return ToolResult(
                content=f"Error: could not write '{path}'. Continue without it."
            )
        return ToolResult(
            content=f"Wrote {len(data)} bytes to {path}.",
            state_patch={"fs_files": {path: len(data)}},
        )


class FsReadTool(GraphTool):
    name = "fs_read"
    credential_ref = None
    description = (
        "Read a file from your scratch space. Large files are read in slices: "
        "pass offset/length (in characters) to page through; the result states "
        "the file's total size so you know whether more remains."
    )
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Relative file path."},
            "offset": {
                "type": "integer",
                "description": "Character offset to start from (default 0).",
            },
            "length": {
                "type": "integer",
                "description": (
                    f"How many characters to read (default {_DEFAULT_READ_CHARS}, "
                    f"max {_MAX_READ_CHARS})."
                ),
            },
        },
        "required": ["path"],
    }

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        prefix = _prefix(context)
        if prefix is None:
            return ToolResult(content=_NO_NAMESPACE_MSG)
        path = safe_path(args.get("path"))
        if path is None:
            return ToolResult(content="Error: invalid path.")
        try:
            offset = max(0, int(args.get("offset") or 0))
        except (TypeError, ValueError):
            offset = 0
        try:
            length = int(args.get("length") or _DEFAULT_READ_CHARS)
        except (TypeError, ValueError):
            length = _DEFAULT_READ_CHARS
        length = max(1, min(length, _MAX_READ_CHARS))

        try:
            text = (await _stored(prefix, context.store.get, f"{prefix}{path}")).decode("utf-8", errors="replace")
        except KeyError:
            return ToolResult(
                content=f"Error: '{path}' does not exist. Use fs_list to see what does."
            )
        except Exception as e:
            logger.error("fs_read: FAILED for %s — %s", path, e, exc_info=True)
            return ToolResult(content=f"Error: could not read '{path}'.")

        total = len(text)
        chunk = text[offset:offset + length]
        end = offset + len(chunk)
        header = f"{path} ({total} chars total, showing {offset}-{end})"
        if end < total:
            header += f" — more remains; continue with offset={end}"
        return ToolResult(content=f"{header}:\n{chunk}")


class FsListTool(GraphTool):
    name = "fs_list"
    credential_ref = None
    description = "List the files in your scratch space, with sizes in bytes."
    parameters = {"type": "object", "properties": {}}

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        prefix = _prefix(context)
        if prefix is None:
            return ToolResult(content=_NO_NAMESPACE_MSG)
        try:
            objects = await _stored(prefix, context.store.list, prefix)
        except Exception as e:
            logger.error("fs_list: FAILED — %s", e, exc_info=True)
            return ToolResult(content="Error: could not list the scratch space.")
        if not objects:
            return ToolResult(content="The scratch space is empty.")
        lines = [
            f"{o['key'][len(prefix):]} ({o['size']} bytes)"
            for o in objects
            if o.get("key", "").startswith(prefix)
        ]
        return ToolResult(content="Files in your scratch space:\n" + "\n".join(lines))
