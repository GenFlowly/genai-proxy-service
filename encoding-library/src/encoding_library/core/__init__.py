"""encoding_library.core: chunk, embed, index and search, with no cloud dependency.

Importing this package pulls in only the standard library. Drivers (boto3,
pymilvus, psycopg, onnxruntime, httpx, tiktoken) load inside the module that
uses them, when it is used.
"""
from encoding_library.core.config import (  # noqa: F401
    MODE_BATCH, MODE_SYNC, POLICY_RECALL, POLICY_SEARCH, POLICY_TOOL, ConfigError, RagConfig,
)
from encoding_library.core.rag import KindSpec, Rag, UnknownKind, embed_everything  # noqa: F401
from encoding_library.core.registry import (  # noqa: F401
    ChainRegistry, ChunkParams, ManifestRegistry, ModelRegistry, ModelSpec, StaticRegistry, UnknownModel,
    split_model_id,
)
from encoding_library.core.search.policy import Policy, recall_policy, search_policy, tool_policy  # noqa: F401
from encoding_library.core.types import (  # noqa: F401
    Chunk, ChunkRef, CollectionInfo, Doc, EmbedTarget, Hit, Item, SearchResult, StoredChunk, TextHit, VectorHit,
    VectorRow,
)
