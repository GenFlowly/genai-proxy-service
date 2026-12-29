"""encoding_library: `core` and `adapters` are the library (see README.md).

The names below are the earlier API, still used by the Lambdas and the engine
until they move to `core`; they load on first use so that importing
`encoding_library.core` needs none of their dependencies.
"""
_LEGACY = {
    "ChunkerFactory": ("encoding_library.chunkers.factory", "ChunkerFactory"),
    "ChunkingType": ("encoding_library.chunkers.enums", "ChunkingType"),
    "RecursiveTechnique": ("encoding_library.chunkers.enums", "RecursiveTechnique"),
    "EmbeddingKeyMissing": ("encoding_library.utils.embedding_utils", "EmbeddingKeyMissing"),
    "create_embeddings": ("encoding_library.utils.embedding_utils", "create_embeddings"),
    "cosine_similarity": ("encoding_library.utils.embedding_utils", "cosine_similarity"),
    "get_embedding_model": ("encoding_library.utils.embedding_utils", "get_embedding_model"),
    "get_embedding_model_for_customer": ("encoding_library.utils.embedding_utils",
                                         "get_embedding_model_for_customer"),
}

__all__ = sorted(_LEGACY)


def __getattr__(name):
    try:
        module, attribute = _LEGACY[name]
    except KeyError:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}") from None
    import importlib

    value = getattr(importlib.import_module(module), attribute)
    globals()[name] = value
    return value
