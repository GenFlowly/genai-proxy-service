"""What an embedding model's name says about it."""
from typing import Optional


def is_contextualized_model(model_name: Optional[str]) -> bool:
    """
    True for Voyage contextualized chunk embedding models (voyage-context-*).
    These use the /contextualizedembeddings endpoint with document-grouped
    inputs instead of the flat /embeddings endpoint.
    """
    return bool(model_name) and model_name.startswith("voyage-context")
