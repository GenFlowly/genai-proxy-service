"""
The engine prices from the LiteLLM price map bundled with the pinned litellm
(I-9 rule 15). Without LITELLM_LOCAL_MODEL_COST_MAP=True, importing litellm
fetches the map from GitHub: about 2 s on every cold start, a start-up that
depends on GitHub, and a network call at launch on the Mac.

Import this module before anything imports litellm. The Dockerfile sets the
variable too; setdefault keeps an explicit value, and assert_local() refuses to
start when that value (or an earlier litellm import) made litellm load a remote
map. A model missing from the bundled map prices as null, never as a guess.
"""
import os
from importlib.metadata import PackageNotFoundError, version

FLAG = "LITELLM_LOCAL_MODEL_COST_MAP"

os.environ.setdefault(FLAG, "True")


def source_info() -> dict:
    """Where litellm loaded its price map from, and which bundled map it is."""
    from litellm.litellm_core_utils.get_model_cost_map import get_model_cost_map_source_info

    info = get_model_cost_map_source_info()
    try:
        litellm_version = version("litellm")
    except PackageNotFoundError:
        litellm_version = None
    return {
        "source": info.get("source"),
        "forced_local": bool(info.get("is_env_forced")),
        "litellm": litellm_version,
        "revision": info.get("source_revision"),
    }


def assert_local() -> dict:
    """The bundled map is the one in use; raises otherwise. Returns source_info()."""
    info = source_info()
    if info["source"] != "local" or not info["forced_local"]:
        raise RuntimeError(
            f"litellm tried a remote price map ({info['source']}); set {FLAG}=True before litellm is imported"
        )
    return info
