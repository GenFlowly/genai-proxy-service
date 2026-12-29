"""The one chunker: a text cut at paragraph breaks, then line breaks, then
spaces, then characters, into pieces under `size_tokens`, and neighbouring
pieces joined up to that size with up to `overlap_tokens` of the chunk before
repeated at the start of the next.

Its output is, byte for byte, that of LangChain's
`RecursiveCharacterTextSplitter.from_tiktoken_encoder(chunk_size, chunk_overlap).split_text`
for the same sizes: the vectors already stored were made from those chunks, so
a change of output here is a re-embed of every index. tests/test_chunk_recursive.py
holds the two together. The one difference: a text that names one of the
encoding's special tokens is cut with the token counted as ordinary text,
where LangChain raises.

Tokens are counted with tiktoken (ChunkParams.encoder). With a `cache_dir` the
encoding is built from the two files export_encoding() wrote there and nothing
is fetched; without one tiktoken loads it its own way, which downloads it on
first use.
"""
import base64
import hashlib
import json
import os
import re
import threading
from collections import deque
from typing import Any, Callable, Optional, Sequence

from encoding_library.core.registry import ENCODER, SPLITTER, ChunkParams
from encoding_library.core.types import Chunk

SEPARATORS = ("\n\n", "\n", " ", "")
RANKS_SUFFIX = ".tiktoken"
MANIFEST_SUFFIX = ".json"

_ENCODER_NAME = re.compile(r"[A-Za-z0-9_]+\Z")
_encodings: dict[tuple[str, Optional[str]], Any] = {}
_lock = threading.Lock()


class EncodingUnavailable(RuntimeError):
    """The cache folder cannot give the encoding. `code` is a stable word:
    bad_name, not_exported, corrupt."""

    def __init__(self, code: str, encoder: str):
        super().__init__(f"tiktoken encoding {encoder!r}: {code}")
        self.code = code


def _paths(cache_dir: str, encoder: str) -> tuple[str, str]:
    if not isinstance(encoder, str) or not _ENCODER_NAME.match(encoder):
        raise EncodingUnavailable("bad_name", str(encoder)[:40])
    return os.path.join(cache_dir, encoder + RANKS_SUFFIX), os.path.join(cache_dir, encoder + MANIFEST_SUFFIX)


def _write(path: str, data: bytes) -> None:
    partial = f"{path}.{os.getpid()}.{threading.get_ident()}.partial"
    with open(partial, "wb") as f:
        f.write(data)
    os.replace(partial, path)


def export_encoding(cache_dir: str, encoder: str = ENCODER) -> list[str]:
    """Writes what `cache_dir` needs to count `encoder` tokens with no network:
    `<encoder>.tiktoken` (a line per token: base64 of its bytes, its rank) and
    `<encoder>.json` (the split pattern, the special tokens, the sha256 of the
    first file). Needs the encoding from tiktoken, so the network or tiktoken's
    own cache: a build step. The paths written."""
    import tiktoken

    ranks_path, manifest_path = _paths(cache_dir, encoder)
    source = tiktoken.get_encoding(encoder)
    ranks: dict[bytes, int] = source._mergeable_ranks
    special: dict[str, int] = source._special_tokens
    lines = b"".join(base64.b64encode(token) + b" " + str(rank).encode("ascii") + b"\n"
                     for token, rank in sorted(ranks.items(), key=lambda pair: pair[1]))
    manifest = {"name": encoder, "pat_str": source._pat_str, "special_tokens": dict(special),
                "sha256": hashlib.sha256(lines).hexdigest()}
    os.makedirs(cache_dir, exist_ok=True)
    _write(ranks_path, lines)
    _write(manifest_path, json.dumps(manifest, indent=2, sort_keys=True).encode("utf-8"))
    return [ranks_path, manifest_path]


def _from_cache(cache_dir: str, encoder: str):
    import tiktoken

    ranks_path, manifest_path = _paths(cache_dir, encoder)
    try:
        with open(manifest_path, "rb") as f:
            manifest_bytes = f.read()
        with open(ranks_path, "rb") as f:
            lines = f.read()
    except OSError:
        raise EncodingUnavailable("not_exported", encoder) from None
    try:
        manifest = json.loads(manifest_bytes)
        if manifest["name"] != encoder or hashlib.sha256(lines).hexdigest() != manifest["sha256"]:
            raise ValueError("the files are not the exported pair")
        ranks: dict[bytes, int] = {}
        for line in lines.splitlines():
            token, rank = line.split()
            ranks[base64.b64decode(token)] = int(rank)
        return tiktoken.Encoding(encoder, pat_str=manifest["pat_str"], mergeable_ranks=ranks,
                                 special_tokens={str(k): int(v) for k, v in manifest["special_tokens"].items()})
    except (ValueError, KeyError, TypeError, AttributeError):
        raise EncodingUnavailable("corrupt", encoder) from None


def encoding(encoder: str = ENCODER, cache_dir: Optional[str] = None):
    """The tiktoken encoding, loaded once per (encoder, cache_dir) in the process."""
    key = (encoder, cache_dir)
    found = _encodings.get(key)
    if found is None:
        with _lock:
            found = _encodings.get(key)
            if found is None:
                if cache_dir:
                    found = _from_cache(cache_dir, encoder)
                else:
                    import tiktoken

                    found = tiktoken.get_encoding(encoder)
                _encodings[key] = found
    return found


def forget_encodings() -> None:
    """Drops the loaded encodings (a cache folder that was rewritten; tests)."""
    with _lock:
        _encodings.clear()


def _counter(encode: Callable[[str], Sequence[int]]) -> Callable[[str], int]:
    characters: dict[str, int] = {}

    def count(piece: str) -> int:
        if len(piece) != 1:
            return len(encode(piece))
        tokens = characters.get(piece)
        if tokens is None:
            tokens = characters[piece] = len(encode(piece))
        return tokens

    return count


def _pieces(text: str, separator: str) -> list[str]:
    """The text cut at the separator, which stays at the start of the piece after it."""
    if not separator:
        return list(text)
    first, *rest = text.split(separator)
    pieces = [first] if first else []
    pieces.extend(separator + piece for piece in rest)
    return pieces


def _merge(pieces: Sequence[str], lengths: Sequence[int], size: int, overlap: int) -> list[str]:
    """Consecutive pieces joined into chunks of at most `size` tokens (by the
    sum of the pieces' own counts), each chunk starting with the last pieces of
    the one before while they fit in `overlap`. A chunk is stripped; one that is
    only whitespace is left out."""
    chunks: list[str] = []
    window: deque[tuple[str, int]] = deque()
    total = 0

    def close() -> None:
        joined = "".join(piece for piece, _ in window).strip()
        if joined:
            chunks.append(joined)

    for piece, length in zip(pieces, lengths):
        if total + length > size and window:
            close()
            while total > overlap or (total + length > size and total > 0):
                total -= window.popleft()[1]
        window.append((piece, length))
        total += length
    close()
    return chunks


def _split(text: str, separators: Sequence[str], size: int, overlap: int, count: Callable[[str], int]) -> list[str]:
    separator, finer = "", ()
    for index, candidate in enumerate(separators):
        if not candidate:
            break
        if candidate in text:
            separator, finer = candidate, separators[index + 1:]
            break
    chunks: list[str] = []
    small: list[str] = []
    lengths: list[int] = []
    for piece in _pieces(text, separator):
        length = count(piece)
        if length < size:
            small.append(piece)
            lengths.append(length)
            continue
        if small:
            chunks.extend(_merge(small, lengths, size, overlap))
            small, lengths = [], []
        if finer:
            chunks.extend(_split(piece, finer, size, overlap, count))
        else:
            # A single character of `size` tokens or more: kept whole and unstripped.
            chunks.append(piece)
    if small:
        chunks.extend(_merge(small, lengths, size, overlap))
    return chunks


def split(text: str, params: ChunkParams, *, cache_dir: Optional[str] = None) -> list[str]:
    """The text's chunks in order; none for an empty or whitespace-only text.
    ValueError for sizes no splitter can honour or a splitter that is not this one."""
    if params.splitter != SPLITTER:
        raise ValueError(f"this splitter is {SPLITTER}, not {params.splitter}")
    size, overlap = int(params.size_tokens), int(params.overlap_tokens)
    if size <= 0 or overlap < 0 or overlap > size:
        raise ValueError("chunk sizes need 0 < size_tokens and 0 <= overlap_tokens <= size_tokens")
    if not text:
        return []
    return _split(text, SEPARATORS, size, overlap, _counter(encoding(params.encoder, cache_dir).encode_ordinary))


def chunk(text: str, params: ChunkParams, *, cache_dir: Optional[str] = None) -> list[Chunk]:
    """split() as Chunks, `n` counting from 0 with no gap."""
    return [Chunk(n, piece) for n, piece in enumerate(split(text, params, cache_dir=cache_dir))]
