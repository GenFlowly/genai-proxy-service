"""The embedding models a request may name.

The registry (encoding_library.utils.model_registry.EMBEDDING_MODEL_DIMENSIONS)
is the platform's list of models with a known vector dimension. On a platform
cluster the shared '{type}_{model}' collections are every tenant's, so only a
registry model may define one, at the registry's dimension: a request's own
dimension or model name would decide the schema for every customer on it.
"""
from typing import Optional

from encoding_library.utils.model_registry import EMBEDDING_MODEL_DIMENSIONS

from services.server_messages import EMBEDDING_MODEL_NOT_ALLOWED, Refused


def registry_dimension(model_type: Optional[str], model_name: Optional[str]) -> Optional[int]:
    """The registry's vector dimension of the model, None when it is not a registry model."""
    return EMBEDDING_MODEL_DIMENSIONS.get((model_type, model_name))


def require_registry_model(model_type: Optional[str], model_name: Optional[str]) -> int:
    """The registry dimension of a registry model; Refused otherwise."""
    dim = registry_dimension(model_type, model_name)
    if dim is None:
        raise Refused(EMBEDDING_MODEL_NOT_ALLOWED, "This embedding model is not one the platform supports")
    return dim
