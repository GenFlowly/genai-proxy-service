"""OpenAI's Batch API for embeddings (Files with purpose `batch`, then Batches)."""
import time

from encoding_library.adapters import openai
from encoding_library.adapters._hosted import DEFAULT_BACKOFF_SECONDS, DEFAULT_RETRIES, DEFAULT_TIMEOUT_SECONDS
from encoding_library.adapters._hosted_batch import DEFAULT_TRANSFER_TIMEOUT_SECONDS, HostedBatch
from encoding_library.core.embed.protocol import BatchInput, BatchLimits
from encoding_library.core.net.transport import Transport
from encoding_library.core.registry import ModelSpec

# OpenAI takes 50,000 requests and a 200 MB file a batch, and its only
# completion window is 24 hours. A job is kept to what one download of its
# output can hold: a vector a line, up to about 75 kB at 3,072 dimensions.
LIMITS = BatchLimits(max_inputs=1000, max_bytes=50 * 1024 * 1024, completion_window_hours=24.0)


class OpenAIBatch(HostedBatch):
    name = openai.NAME

    def __init__(self, transport: Transport, *, limits: BatchLimits = LIMITS, clock=time.time,
                 retries: int = DEFAULT_RETRIES, backoff: float = DEFAULT_BACKOFF_SECONDS,
                 timeout: float = DEFAULT_TIMEOUT_SECONDS, transfer_timeout: float = DEFAULT_TRANSFER_TIMEOUT_SECONDS):
        super().__init__(transport, limits=limits, clock=clock, retries=retries, backoff=backoff, timeout=timeout,
                         transfer_timeout=transfer_timeout, refusal=openai.refusal)

    def _line(self, item: BatchInput, spec: ModelSpec) -> dict:
        return {"custom_id": item.custom_id, "method": "POST", "url": self.endpoint,
                "body": {"model": spec.name, "input": item.text, "encoding_format": "float"}}

    def _batch(self, file_id: str, spec: ModelSpec) -> dict:
        return {"input_file_id": file_id, "endpoint": self.endpoint, "completion_window": self._window}
