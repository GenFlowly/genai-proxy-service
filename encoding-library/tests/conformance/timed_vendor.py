"""A vendor behind a Transport on which every request takes time."""
from encoding_library.adapters.memory import hash_vectors
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.registry import ModelSpec


class Timed:
    """Each request takes `seconds` of the clock `at`. One over its time limit,
    and every one `hangs(method, path)` picks, takes the whole limit and has no answer."""
    injects_key = False

    def __init__(self, server, *, seconds: float = 1.0):
        self.server, self.seconds = server, seconds
        self.at = 0.0
        self.hangs = lambda method, path: False
        self.asked: list[tuple[str, str, float]] = []

    def request(self, vendor, method, path, *, timeout=60.0, **kwargs):
        self.asked.append((method, path, timeout))
        if self.hangs(method, path) or self.seconds > timeout:
            self.at += timeout
            raise EmbeddingError("unavailable", f"{vendor}: ReadTimeout", retriable=True)
        self.at += self.seconds
        return self.server.request(vendor, method, path, timeout=timeout, **kwargs)


def with_embeddings(server_class: type) -> type:
    """The fake of a vendor's batch endpoints with its embeddings endpoint too."""
    class Server(server_class):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            self.embedded: list[str] = []

        def _route(self, method, parts, body, files, data):
            if parts != ["v1", "embeddings"]:
                return super()._route(method, parts, body, files, data)
            self.embedded += body["input"]
            vectors = hash_vectors(body["input"], ModelSpec("m", self.vendor, "m", self._dims, 1), None)
            return self._answer({"data": [{"index": n, "embedding": vector} for n, vector in enumerate(vectors)],
                                 "usage": {"total_tokens": len(body["input"])}})

    return Server
