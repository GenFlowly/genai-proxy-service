"""The embedding models a request may name.

The registry (encoding_library.utils.model_registry.EMBEDDING_MODEL_DIMENSIONS)
is the platform's list of models with a known vector dimension. On a platform
cluster the shared '{type}_{model}' collections are every tenant's, so only a
registry model may define one, at the registry's dimension: a request's own
dimension or model name would decide the schema for every customer on it.

An encode request may name a registry model or a hosted model (voyage,
openai) whose name follows its vendor's convention, the rule genai-proxy-server
applies to a customer's choice (EmbeddingConstants.vendorFor) before its
probed catalog: a hosted model embeds at the vendor on the customer's key and
loads nothing here. A sentence-transformer model is a Hugging Face repository
the Lambda downloads (over a gigabyte for the large registry models) and runs
in its 512 MB /tmp, and no first-party client sends one, so a request may name
one only when ENCODING_LOCAL_MODELS_ENABLED is true, and then only a registry one.
"""
import os
import re
from typing import Optional

from encoding_library.utils.model_registry import EMBEDDING_MODEL_DIMENSIONS, resolve_model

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


_HOSTED_MODEL_NAMES = {
    "voyage": re.compile(r"voyage-[a-z0-9][a-z0-9.-]{0,62}"),
    "openai": re.compile(r"text-embedding-[a-z0-9][a-z0-9.-]{0,62}"),
}


_LOCAL_MODEL_TYPES = {"sentence-transformer"}


def local_models_enabled() -> bool:
    return os.environ.get("ENCODING_LOCAL_MODELS_ENABLED", "").strip().lower() == "true"


def require_accepted_model(model_type: Optional[str], model_name: Optional[str]) -> None:
    """Refused unless the model (unset parts resolve to the registry default)
    is a vendor-named hosted model, a hosted registry model, or, with local
    models enabled, a registry sentence-transformer model."""
    model_type, model_name = resolve_model(model_type, model_name)
    if model_type in _LOCAL_MODEL_TYPES and not local_models_enabled():
        raise Refused(EMBEDDING_MODEL_NOT_ALLOWED, "This embedding model is not accepted")
    if registry_dimension(model_type, model_name) is not None:
        return
    pattern = _HOSTED_MODEL_NAMES.get(model_type) if isinstance(model_type, str) else None
    if pattern is None or not isinstance(model_name, str) or not pattern.fullmatch(model_name):
        raise Refused(EMBEDDING_MODEL_NOT_ALLOWED, "This embedding model is not accepted")
