"""Which models an account embeds with: one rule for whoever writes its
vectors and whoever asks them a question. A question embedded in another model
than the items finds none of them.

It is the proxy's rule too (AccountEmbeddingModelService): the model the
customer chose when they have its vendor's key, else the default model of a
vendor they have a key for. The caller looks for the keys, in the order given
here, and reads the settings: nothing here reads a table or the environment.
"""
from typing import Mapping, Optional

# The settings that hold the choice (CustomerPreferences): the first that is set counts.
MODEL_SETTINGS = ("embeddingModelConversations", "embeddingModel", "embeddingModelNotes")
# With a key of each and no choice, the vendor whose key serves embeddings alone comes first.
VENDORS = ("voyage", "openai")
_PREFIXES = {"voyage": "voyage", "openai": "text-embedding"}
_DEFAULTS = {"voyage": "voyage-4-large", "openai": "text-embedding-3-small"}


def default_model(vendor: str, configured: Optional[str] = None) -> str:
    """`configured`: EMBEDDING_DEFAULT_MODELS, as "voyage=voyage-4-large,openai=...".
    """
    for entry in (configured or "").split(","):
        name, _, model = entry.partition("=")
        if name.strip().lower() == vendor and model.strip():
            return model.strip()
    return _DEFAULTS[vendor]


def account_models(settings: Mapping[str, Optional[str]], configured: Optional[str] = None) -> list[tuple[str, str]]:
    """(vendor, model) the account may embed with: the first one it has a key
    for is its model. `settings` holds its MODEL_SETTINGS."""
    chosen = next((value for value in ((settings.get(name) or "").strip() for name in MODEL_SETTINGS) if value), "")
    models = [(vendor, chosen) for vendor in VENDORS if chosen.startswith(_PREFIXES[vendor])]
    return models + [(vendor, default_model(vendor, configured)) for vendor in VENDORS if vendor not in dict(models)]
