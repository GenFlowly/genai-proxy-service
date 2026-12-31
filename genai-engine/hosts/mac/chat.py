"""Chat as This Mac (I-9 rules 23 and 27, UA-617): what a turn needs from this
Mac's keys, and what it gets when they are there.

* preflight: a turn whose model, or one of whose agent's LLM steps, runs on a
  vendor this Mac has no key for is refused before anything is written, 400
  MAC_VENDOR_KEY_MISSING {vendor}: the page links to Settings. A Code agent's
  coding steps need no key; a turn of only coding steps is never refused.
* titles: with a key, a new conversation's title is written by the model once
  the first reply is in, over the first prompt the turn put there. Without a
  key, the first prompt stays the title.

Memory extraction, the snapshot fold and request agents are not on the
engine's path yet (UA-587, UA-619): without a key nothing of theirs runs, and
with one they wait for that work.
"""
import asyncio
import json
import logging
from typing import Optional

from hosts.mac import keys

logger = logging.getLogger(__name__)

TITLE_PROMPT = ("Title for this conversation, in at most six words, in the language of the message. "
                "Answer with the title only.")
TITLE_MAX_TOKENS = 40
TITLE_CHARS = 80
_title_tasks: set[asyncio.Task] = set()


class KeyMissing(Exception):
    def __init__(self, vendor: str):
        super().__init__(vendor)
        self.vendor = vendor


def _config(node: dict) -> dict:
    raw = node.get("config")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "{}")
        except ValueError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _agent_nodes(partition: str, agent_id: Optional[str]) -> Optional[list]:
    import ports
    from ports import partition as engine_partition

    storage = ports.installed("storage")
    with engine_partition.use(partition):
        found = storage.graph_by_id(agent_id) if agent_id else storage.default_graph(partition)
    return found[1] if found else None


def vendor_label(vendor: str) -> str:
    from hosts.mac import models

    return models._DISPLAY_NAMES.get(models.catalog_id(vendor)) or vendor


def needed_vendors(partition: str, body: dict, ai_config: dict) -> list[str]:
    """The gateway vendors the turn calls on its own keys, first the turn's."""
    from graph import node_types
    from graph.credentials import provider_for_vendor

    nodes = _agent_nodes(partition, body.get("agentId") or None)
    kinds = [node_types.NODE_KINDS.get(n.get("nodeType")) for n in nodes or []]
    out: list[str] = []
    if nodes is None or any(kind != node_types.CODING for kind in kinds):
        turn_vendor = keys.gateway_vendor(str(ai_config.get("aiVendor") or ""))
        if turn_vendor:
            out.append(turn_vendor)
    for node in nodes or []:
        step_vendor = _config(node).get("vendor")
        vendor = keys.provider_vendor(provider_for_vendor(step_vendor)) if isinstance(step_vendor, str) and step_vendor else None
        if vendor and vendor not in out:
            out.append(vendor)
    return out


def preflight(partition: str, body: dict, ai_config: dict) -> None:
    """Raises KeyMissing for the first vendor the turn needs a key for."""
    for vendor in needed_vendors(partition, body, ai_config):
        if not keys.has(partition, "llm", vendor):
            raise KeyMissing(vendor_label(vendor))


def title_model(partition: str, turn_vendor: Optional[str], turn_model: str) -> Optional[tuple[str, str]]:
    """(gateway vendor, model) for internal generations: the vendor set as
    primary in Settings (its configured model), else the turn's, else any
    vendor with a key on its default model; None without a key."""
    from graph.llm_factory import _DEFAULTS
    from hosts.mac import models

    names = keys.stored(partition)
    llm = [vendor for ns, vendor in names if ns == "llm"]
    if not llm:
        return None
    configured = sorted((keys.meta(partition, "llm", v) for v in llm), key=lambda r: r.get("priority") or 99)
    for row in configured:
        if row.get("selectedModel") and row.get("vendor") in llm:
            return row["vendor"], row["selectedModel"]
    if turn_vendor in llm and turn_model:
        return turn_vendor, turn_model
    for vendor in sorted(llm):
        model = _DEFAULTS.get(models.catalog_id(vendor))
        if model:
            return vendor, model
    return None


async def write_title(partition: str, conversation_id: str, fallback: str, prompt: str, reply: str,
                      vendor: str, model: str) -> Optional[str]:
    """The model's title for the conversation, kept unless someone renamed it meanwhile."""
    import ports
    from graph.llm_factory import get_llm
    from hosts.mac import models
    from ports import partition as engine_partition

    from langchain_core.messages import HumanMessage

    provider = models.catalog_id(vendor)
    with engine_partition.use(partition):
        llm = get_llm(provider, ports.installed("credentials").llm(partition, provider), model,
                      max_tokens=TITLE_MAX_TOKENS)
        answer = await llm.ainvoke([HumanMessage(f"{TITLE_PROMPT}\n\n{prompt[:2000]}\n\n{reply[:1000]}")])
    content = answer.content if isinstance(answer.content, str) else " ".join(
        p.get("text", "") for p in answer.content or [] if isinstance(p, dict))
    title = " ".join(content.strip().strip('"').split())[:TITLE_CHARS]
    if not title:
        return None
    from items import conversations

    storage = ports.installed("storage")

    def keep(_conn):
        row = storage.get_item(partition, "Conversation", {"conversationId": conversation_id})
        if row is None or (row.get("title") or "") not in ("", fallback):
            return False
        conversations.change(storage, partition, row, {"title": title})
        return True

    return title if await asyncio.to_thread(storage.db.write, keep) else None


async def titled(timeout: float) -> None:
    """Waits for the titles being written, `timeout` seconds at most."""
    if _title_tasks:
        await asyncio.wait(set(_title_tasks), timeout=timeout)


def title_after(finalizer: Optional[asyncio.Task], partition: str, conversation_id: str, prompt: str,
                turn_vendor: Optional[str], turn_model: str) -> None:
    """Once the first reply is written: the model's title, with a key. Best
    effort: a failure keeps the first prompt as the title."""
    if finalizer is None or not prompt.strip():
        return
    fallback = " ".join(prompt.split())[:TITLE_CHARS]

    async def run(result: dict):
        chosen = await asyncio.to_thread(title_model, partition, turn_vendor, turn_model)
        if chosen is None or result.get("status") not in ("ok",):
            return
        try:
            await write_title(partition, conversation_id, fallback, prompt, result.get("text") or "", *chosen)
        except Exception as e:
            logger.warning("No title from the model for a conversation (%s)", type(e).__name__)

    def done(task: asyncio.Task):
        if task.cancelled() or task.exception() is not None:
            return
        follow = asyncio.get_running_loop().create_task(run(task.result() or {}))
        _title_tasks.add(follow)
        follow.add_done_callback(_title_tasks.discard)

    finalizer.add_done_callback(done)
