"""A list of texts, or of documents, cut into vendor calls within the vendor's Limits."""
from typing import Callable, Optional, Sequence

from encoding_library.core.embed.protocol import Limits

# What a vendor adds around an input before it counts tokens: start and end
# markers, the prompt an input type stands for.
INPUT_OVERHEAD_TOKENS = 16

# How many chunks of a document a contextual model reads together. The stored
# vectors of these models were made in runs of this many chunks from the
# document's first: any other number gives a document other vectors than those.
CONTEXT_WINDOW_CHUNKS = 25


def token_bound(text: str) -> int:
    """An upper bound on a text's tokens under any tokenizer: a token is never
    shorter than one UTF-8 byte. Counting needs no model file, and a call
    sized by it is never over the vendor's budget."""
    return len(text.encode("utf-8", "surrogatepass")) + INPUT_OVERHEAD_TOKENS


def cut_to(text: str, window: int, *, tokens: Callable[[str], int] = token_bound) -> str:
    """The start of `text` that `tokens` counts at no more than `window`,
    within 2% of the longest such; the text itself when it fits. No start more
    than twice as long as the answer is counted, so a very long text costs no
    more than a long one, and a text that fits by the byte bound is not
    counted at all."""
    if token_bound(text) <= window:
        return text
    # UTF-8 takes at most four bytes a character: this many always fit.
    fits = max(0, (window - INPUT_OVERHEAD_TOKENS) // 4)
    while True:
        size = min(max(1, fits * 2), len(text))
        if tokens(text[:size]) > window:
            break
        if size == len(text):
            return text
        fits = size
    while size - fits > max(1, size // 64):
        middle = (fits + size) // 2
        if tokens(text[:middle]) > window:
            size = middle
        else:
            fits = middle
    return text[:fits]


def split_calls(texts: Sequence[str], limits: Limits, *,
                tokens: Callable[[str], int] = token_bound) -> list[list[str]]:
    """`texts` in order, in runs of at most limits.max_inputs and, where the
    vendor has a budget, at most limits.max_tokens_per_call by `tokens`. A
    text over the budget alone is a run of its own."""
    if limits.max_inputs < 1:
        raise ValueError("max_inputs must be at least 1")
    budget = limits.max_tokens_per_call
    runs: list[list[str]] = []
    run: list[str] = []
    used = 0
    for text in texts:
        cost = tokens(text) if budget is not None else 0
        if run and (len(run) >= limits.max_inputs or (budget is not None and used + cost > budget)):
            runs.append(run)
            run, used = [], 0
        run.append(text)
        used += cost
    if run:
        runs.append(run)
    return runs


def by_document(texts: Sequence[str], groups: Optional[Sequence[int]]) -> list[list[str]]:
    """`texts` as documents, by the lengths in `groups` (Vendor.embed); each
    text on its own without them."""
    sizes = [1] * len(texts) if groups is None else list(groups)
    if sum(sizes) != len(texts) or any(size < 1 for size in sizes):
        raise ValueError("groups are the lengths of the documents the texts belong to")
    documents, start = [], 0
    for size in sizes:
        documents.append(list(texts[start:start + size]))
        start += size
    return documents


def _fits(texts: Sequence[str], limits: Limits) -> bool:
    """Whether one call takes `texts` by the byte bound. No counter says more
    than that, so what fits by it needs no other count."""
    budget = limits.max_tokens_per_call
    return len(texts) <= limits.max_inputs and (budget is None or sum(map(token_bound, texts)) <= budget)


def document_windows(document: Sequence[str], limits: Limits, *,
                     tokens: Callable[[str], int] = token_bound) -> list[list[str]]:
    """The contexts a contextual model reads a document's chunks in: runs of
    CONTEXT_WINDOW_CHUNKS from its first chunk, in order. A run over `limits`
    is cut again into windows of whole chunks, and the runs after it stay
    where they are. A sync call and a batch job cut a document here, with the
    same limits and counter: where it is cut is part of what its vectors mean."""
    windows: list[list[str]] = []
    for start in range(0, len(document), CONTEXT_WINDOW_CHUNKS):
        run = list(document[start:start + CONTEXT_WINDOW_CHUNKS])
        windows += [run] if _fits(run, limits) else split_calls(run, limits, tokens=tokens)
    return windows


def pack_windows(windows: Sequence[Sequence[str]], limits: Limits, *,
                 tokens: Callable[[str], int] = token_bound) -> list[list[Sequence[str]]]:
    """Whole windows in order, in calls that keep `limits` over all their
    texts. A window over the limits alone is a call of its own."""
    if windows and _fits([text for window in windows for text in window], limits):
        return [list(windows)]
    budget = limits.max_tokens_per_call
    calls: list[list[Sequence[str]]] = []
    call: list[Sequence[str]] = []
    count = used = 0
    for window in windows:
        cost = sum(tokens(text) for text in window) if budget is not None else 0
        if call and (count + len(window) > limits.max_inputs or (budget is not None and used + cost > budget)):
            calls.append(call)
            call, count, used = [], 0, 0
        call.append(window)
        count += len(window)
        used += cost
    if call:
        calls.append(call)
    return calls


def shares(total: Optional[int], weights: Sequence[int]) -> list[Optional[int]]:
    """`total` split over the (positive) weights in whole numbers that add up to it."""
    if total is None:
        return [None] * len(weights)
    whole = sum(weights)
    parts = [total * w // whole for w in weights]
    by_remainder = sorted(range(len(weights)), key=lambda i: (-(total * weights[i] % whole), i))
    for i in by_remainder[:total - sum(parts)]:
        parts[i] += 1
    return parts
