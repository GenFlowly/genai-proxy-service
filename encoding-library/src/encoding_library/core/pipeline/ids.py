"""The ids a vendor sees in a batch job, in place of ours, and the mark of what
an item's vectors were made from.

A job's own id is random and stays in our stores. Every name the vendor gets
is keyed with it: whoever holds a request file cannot check a guess of a
customer or an item against it, and one item is named anew in every job.
"""
import hashlib
import hmac
import json
import secrets
from typing import Optional, Sequence

from encoding_library.core.embed.protocol import GROUP_ID_CHARS
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import StoredChunk

_SEPARATOR = "\x1f"
_CUSTOM_ID_CHARS = 40
_NAME_CHARS = 32
_KEY_MARK_CHARS = 16
_MADE_FROM_CHARS = 32


def _token(job_id: str, fields: tuple, length: int) -> str:
    return hmac.new(job_id.encode("utf-8"), _SEPARATOR.join(fields).encode("utf-8"), hashlib.sha256).hexdigest()[:length]


def new_job_id() -> str:
    return secrets.token_hex(16)


def job_name(job_id: str) -> str:
    """What a vendor is told of a job to find it by again. It does not give the id away."""
    return _token(job_id, ("job",), _NAME_CHARS)


def key_mark(job_id: str, key: Optional[str]) -> str:
    """Tells later whether a key is the one a job was sent with; "" for none.
    The key cannot be found out from it, nor that two jobs were sent with the same."""
    return _token(job_id, ("key", key), _KEY_MARK_CHARS) if key else ""


def custom_id(job_id: str, partition: str, kind: str, key: str, mark: str, n: int) -> str:
    """An opaque token for one chunk of an item, the same whenever it is asked
    for. `mark` is `made_from` of the item's chunks: a result never answers for
    a text it was not made from, also when that changed under its version. The
    unit separator keeps the fields apart (keys hold `#`, `|`, `:`)."""
    return _token(job_id, (str(partition), str(kind), str(key), mark, str(int(n))), _CUSTOM_ID_CHARS)


def group_id(job_id: str, partition: str, kind: str, key: str, mark: str) -> str:
    """The same for an item, whose chunks are one document. A custom id's
    fields end in a number and these in a word, so no item's group is made
    from the same text as any chunk's id."""
    return _token(job_id, (str(partition), str(kind), str(key), mark, "group"), GROUP_ID_CHARS)


def made_from(spec: ModelSpec, chunks: Sequence[StoredChunk]) -> str:
    """The same for an item's chunks as long as their vectors would be, with
    what a search filters them by: the version and the texts, whose they are,
    and what of the model shapes a vector. It gives none of that away.

    `meta` is no part of it: a title or a category that changes without a new
    version is shown from the text index, and is not worth an embedding."""
    model = (spec.id, spec.revision, spec.dims, spec.pooling, spec.document_prefix, spec.contextual)
    rows = [(*chunk.ref.item, chunk.ref.n, chunk.version, chunk.text, chunk.scope, chunk.parent) for chunk in chunks]
    content = json.dumps((model, rows))
    return hashlib.sha256(content.encode("utf-8")).hexdigest()[:_MADE_FROM_CHARS]
