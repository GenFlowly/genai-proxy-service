"""encoding_library's `Rag` over the sidecar's one SQLite file: how the Mac
cuts, embeds, stores and finds texts. The library is the one the cloud uses;
only what is here differs: the adapters, the local model and what may reach a
vendor.

* A partition is an account of the store. `agent-data` belongs to none: the
  turns and notes of the agents' own folder, which Electron sends
  (hosts/mac/routes/search.py). It is never synced.
* A save writes the words and queues the item (mode `batch`). hosts/mac/search.py
  embeds what waits with `embed_pending`, a few chunks at a time, while the Mac
  may work. There are no batch jobs on the Mac.
* Every table is in the engine's one file and written through its one
  `Database`: opening the file again would drop SQLite's locks on it.
"""
from dataclasses import replace
from pathlib import Path
from typing import Optional

from encoding_library.adapters.dynamo_registry import HOSTED_MODELS, hosted_spec
from encoding_library.adapters.onnx_vendor import OnnxVendor
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.adapters.sqlite_records import SqliteRecords
from encoding_library.adapters.sqlite_text import SqliteText
from encoding_library.adapters.sqlite_vectors import SqliteVectors
from encoding_library.core.config import MODE_BATCH, RagConfig
from encoding_library.core.embed.estimate import TokenEstimate
from encoding_library.core.rag import Rag, embed_everything
from encoding_library.core.registry import ChainRegistry, ManifestRegistry, ModelSpec, StaticRegistry

from hosts.mac.config import env_int
from hosts.mac.embed_gateway import account_vendors

AGENT_DATA = "agent-data"
ACCOUNT_KINDS = ("conversation", "memory", "instruction", "part")
AGENT_DATA_KINDS = ("turn", "note")
KINDS = ACCOUNT_KINDS + AGENT_DATA_KINDS

GRANITE = "granite-embedding-small-english-r2"
TIKTOKEN_CACHE = "tiktoken_cache"
# One call of the model takes this many chunks at most: a pass looks at the clock between two calls.
CHUNKS_PER_CALL = 16
# The least cosine at which a model's hit is one, where its manifest says none (measured: tests/test_search_answers.py).
FLOORS = {GRANITE: 0.70}
CANDIDATES = 100


def tiktoken_cache_dir() -> Optional[str]:
    """Where the package has the token table (desktop-app/scripts/engine/build.js), or a checkout the library's own."""
    here = Path(__file__).resolve()
    for folder in (here.parents[2] / TIKTOKEN_CACHE, here.parents[3] / "encoding-library" / TIKTOKEN_CACHE):
        if folder.is_dir():
            return str(folder)
    return None


def settings(models_dir: Optional[str]) -> RagConfig:
    config = RagConfig.from_env(default_mode=MODE_BATCH, metrics_host="mac", models_dir=models_dir)
    return replace(config, candidates=env_int("RAG_CANDIDATES", CANDIDATES),
                   local_batch=env_int("EMBED_BATCH", config.local_batch),
                   tiktoken_cache_dir=config.tiktoken_cache_dir or tiktoken_cache_dir())


class InstalledModels(ManifestRegistry):
    """The models in the app's folders; one that was downloaded since is found when it is asked for."""

    def spec(self, model_id: str) -> ModelSpec:
        if model_id not in self._load():
            self.reload()
        spec = super().spec(model_id)
        return spec if spec.floor is not None else replace(spec, floor=FLOORS.get(spec.id))


def open_rag(database, models_dir: Optional[str], downloaded_models_dir: Optional[str] = None, *, vendors=None,
             registry=None) -> Rag:
    config = settings(models_dir)
    if vendors is None:
        vendors = {OnnxVendor.name: OnnxVendor(
            local_batch=config.local_batch, threads=env_int("EMBED_THREADS", 0) or None,
            max_inputs=CHUNKS_PER_CALL, max_input_tokens=config.local_max_input_tokens),
            **account_vendors(TokenEstimate(config.tiktoken_cache_dir))}
    rag = Rag(config, text=SqliteText(database), vectors=SqliteVectors(database),
              records=SqliteRecords(database, kinds=ACCOUNT_KINDS, passthrough_kinds=AGENT_DATA_KINDS, unanswered=True),
              pending=SqlitePending(database), jobs=SqliteJobs(database), vendors=vendors,
              registry=registry or ChainRegistry(
                  InstalledModels([models_dir, downloaded_models_dir]), StaticRegistry(map(hosted_spec, HOSTED_MODELS))),
              may_embed=embed_everything)
    for kind in KINDS:
        rag.register_kind(kind)
    rag.validate()
    return rag
