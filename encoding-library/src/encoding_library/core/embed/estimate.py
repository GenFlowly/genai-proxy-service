"""How many tokens a text is to a vendor whose tokenizer is not here."""
import math
import threading
from typing import Callable, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.embed.calls import INPUT_OVERHEAD_TOKENS, token_bound
from encoding_library.core.registry import ENCODER

ADAPTER = "token_estimate"
# What a current tokenizer makes of prose over what the chunker's encoding does.
MARGIN = 1.2


class TokenEstimate:
    """A counter for core.embed.calls: the chunker's own count (ChunkParams
    .encoder) times MARGIN, plus one for each digit (current tokenizers split a
    number into its digits), never over the byte bound. It is an estimate: a
    call sized by it can still be over a vendor's limit.

    `cache_dir` is the folder core.chunk.recursive.export_encoding wrote, as
    for the chunker; without one tiktoken loads the encoding its own way. When
    it cannot be loaded this counts by the byte bound from then on: that is
    counted once, and never an error."""

    def __init__(self, cache_dir: Optional[str] = None, *, encoder: str = ENCODER):
        self._cache_dir = cache_dir
        self._encoder = encoder
        self._encode: Optional[Callable[[str], Sequence[int]]] = None
        self._unavailable = False
        self._lock = threading.Lock()

    def _load(self) -> Optional[Callable[[str], Sequence[int]]]:
        if self._encode is None and not self._unavailable:
            with self._lock:
                if self._encode is None and not self._unavailable:
                    try:
                        from encoding_library.core.chunk import recursive

                        self._encode = recursive.encoding(self._encoder, self._cache_dir).encode_ordinary
                    except Exception as e:
                        self._unavailable = True
                        metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation="load",
                                      code=getattr(e, "code", None) or type(e).__name__)
        return self._encode

    def __call__(self, text: str) -> int:
        bound = token_bound(text)
        encode = self._load()
        if encode is None:
            return bound
        try:
            counted = len(encode(text))
        except Exception as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation="count", code=type(e).__name__)
            return bound
        digits = sum(map(str.isdigit, text))
        return min(bound, math.ceil(counted * MARGIN) + digits + INPUT_OVERHEAD_TOKENS)
