"""Who is searching decides how strict each leg is."""
from dataclasses import dataclass
from typing import Optional

from encoding_library.core.config import POLICY_RECALL, POLICY_SEARCH, POLICY_TOOL, RagConfig
from encoding_library.core.registry import ModelSpec

GRANULARITY_ITEM = "item"
GRANULARITY_CHUNK = "chunk"
GRANULARITY_PARENT = "parent"


@dataclass(frozen=True)
class Policy:
    """`floor`: the least cosine a semantic hit may have, applied to the vector
    leg before fusion (None: the model's own floor, else `RagConfig.floor`).
    `min_terms`: the distinct query terms a keyword-only hit must hold; a hit
    the vector leg also found is kept whatever it matched.
    `match_all`: the keyword leg wants every term (the last as a prefix), as a
    search bar does; otherwise any term, and `min_terms` decides.
    `granularity`: one result per item (its best chunk), per chunk, or per
    parent: the best item of each one, and every item that has none."""
    name: str
    min_terms: int = 1
    match_all: bool = False
    floor: Optional[float] = None
    granularity: str = GRANULARITY_ITEM

    def floor_for(self, config: RagConfig, spec: Optional[ModelSpec]) -> float:
        if self.floor is not None:
            return self.floor
        if spec is not None and spec.floor is not None:
            return spec.floor
        return config.floor


def policy(name: str, config: RagConfig, *, floor: Optional[float] = None, granularity: Optional[str] = None) -> Policy:
    """`floor` over the one RAG_FLOORS sets for the policy."""
    return Policy(name=name, min_terms=config.min_terms_for(name), match_all=name == POLICY_SEARCH,
                  floor=config.floors.get(name) if floor is None else floor,
                  granularity=granularity or (GRANULARITY_CHUNK if name == POLICY_TOOL else GRANULARITY_ITEM))


def search_policy(config: RagConfig, **kw) -> Policy:
    return policy(POLICY_SEARCH, config, **kw)


def tool_policy(config: RagConfig, **kw) -> Policy:
    return policy(POLICY_TOOL, config, **kw)


def recall_policy(config: RagConfig, **kw) -> Policy:
    return policy(POLICY_RECALL, config, **kw)
