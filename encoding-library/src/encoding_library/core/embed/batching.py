"""A batch job's inputs cut to a vendor's BatchLimits, and its request file."""
import json
from typing import Iterable, Sequence

from encoding_library.core.embed.protocol import BatchInput, BatchLimits, EmbeddingError

# An upper bound on what a vendor's request line holds besides the input's
# text and names: the method, the endpoint, the model's name, a model's
# prefix, the punctuation and the newline.
LINE_OVERHEAD_BYTES = 256


def jsonl(lines: Iterable[dict]) -> bytes:
    """One compact JSON object per line, ASCII only (any text has a form, an
    unpaired surrogate included), no newline after the last."""
    return b"\n".join(json.dumps(line, separators=(",", ":")).encode("ascii") for line in lines)


def line_bytes(item: BatchInput) -> int:
    """An upper bound on the bytes of the input's line in a request file, or
    of its part of a document's line."""
    return sum(len(json.dumps(held)) for held in (item.text, item.custom_id, item.group or "")) + LINE_OVERHEAD_BYTES


def by_group(inputs: Sequence[BatchInput]) -> list[list[BatchInput]]:
    """`inputs` as documents: a run of one `group` is one, an input without a
    group is its own."""
    documents: list[list[BatchInput]] = []
    seen: set[str] = set()
    for item in inputs:
        if item.group is None:
            documents.append([item])
        elif documents and documents[-1][-1].group == item.group:
            documents[-1].append(item)
        elif item.group in seen:
            raise ValueError("the inputs of a group are consecutive")
        else:
            seen.add(item.group)
            documents.append([item])
    return documents


def split_inputs(inputs: Sequence[BatchInput], limits: BatchLimits) -> list[list[BatchInput]]:
    """`inputs` in order, in jobs of at most limits.max_inputs inputs and
    limits.max_bytes of request file (by line_bytes), a group never across two
    jobs. The same inputs and limits always give the same jobs. An input, or a
    group, over a limit alone is EmbeddingError("input_too_large"): no job can
    hold it."""
    if limits.max_inputs < 1 or limits.max_bytes < 1:
        raise ValueError("max_inputs and max_bytes must be at least 1")
    jobs: list[list[BatchInput]] = []
    job: list[BatchInput] = []
    used = 0
    for document in by_group(inputs):
        size = sum(line_bytes(item) for item in document)
        if len(document) > limits.max_inputs or size > limits.max_bytes:
            raise EmbeddingError("input_too_large", "an input, or a group of them, is over what a batch job takes")
        if job and (len(job) + len(document) > limits.max_inputs or used + size > limits.max_bytes):
            jobs.append(job)
            job, used = [], 0
        job.extend(document)
        used += size
    if job:
        jobs.append(job)
    return jobs
