"""Bundled System items as versioned reference data: what every partition
sees read-only and none can change, copied from where the proxy and the Mac
app keep theirs (those copies stay where they are).

- agents/: the System agents, each the proxy's AgentResponse JSON (the
  default Chat agent as the cloud's admin published it, the Mac app's bundled
  Code agents, and the proxy's agent templates as their committed graphs;
  agent_templates/ holds their spec files).
- helpers/builtin-helpers.json: the built-in helpers (HelperService.builtIns).
- request_agents/: the default actions (RequestType) and the proxy's
  request-agent defaults.

`VERSION` is a digest of every file here, so a changed file is a new version
without anyone bumping a number. `seed(storage)` writes the System rows the
engine's read side finds (CustomerGraphs, CustomerHelpers under partition
`System`) once per version.
"""
import functools
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).parent
SYSTEM = "System"
MARK_TABLE = "ReferenceData"
MARK_KEY = "reference"


def _files() -> list[Path]:
    return sorted(p for p in ROOT.rglob("*") if p.is_file() and p.suffix in (".json", ".yaml"))


@functools.lru_cache(maxsize=1)
def version() -> str:
    digest = hashlib.sha256()
    for path in _files():
        digest.update(path.relative_to(ROOT).as_posix().encode())
        digest.update(b"\0")
        digest.update(path.read_bytes())
    return digest.hexdigest()[:16]


def _json(relative: str):
    return json.loads((ROOT / relative).read_text(encoding="utf-8"))


@functools.lru_cache(maxsize=1)
def system_agents() -> tuple:
    """Every System agent as AgentResponse JSON, in file name order."""
    return tuple(json.loads(p.read_text(encoding="utf-8")) for p in sorted((ROOT / "agents").glob("*.json")))


@functools.lru_cache(maxsize=1)
def builtin_helpers() -> tuple:
    return tuple(_json("helpers/builtin-helpers.json")["helpers"])


@functools.lru_cache(maxsize=1)
def request_types() -> tuple:
    return tuple(_json("request_agents/request-types.json")["requestTypes"])


def request_agent_defaults() -> dict:
    return _json("request_agents/request-agent-defaults.json")


def agent_templates() -> list[tuple[str, str]]:
    """The bundled template specs, (file name, YAML text), as index.json lists them."""
    folder = ROOT / "agent_templates"
    return [(name, (folder / name).read_text(encoding="utf-8")) for name in json.loads(
        (folder / "index.json").read_text(encoding="utf-8"))["templates"]]


def seed(storage) -> bool:
    """Writes the System rows for this version, once: each System agent and
    built-in helper as the proxy stores it, and drops System rows a former
    version had and this one hasn't. True when it wrote."""
    mark = storage.get_item(SYSTEM, MARK_TABLE, {"name": MARK_KEY})
    if (mark or {}).get("version") == version():
        return False
    from items import agents, helpers

    agents.seed_system(storage, system_agents())
    helpers.seed_builtins(storage, builtin_helpers())
    storage.put_item(SYSTEM, MARK_TABLE, {"name": MARK_KEY, "version": version()})
    return True
