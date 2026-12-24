"""The level a coding job may work at, shared by both hosts' coding bindings."""
from typing import Optional

# What a coding agent may do, from least to most (the proxy's CodingLevel).
LEVELS = ("read", "edit", "edit_and_run")


def capped_preference(preference: Optional[dict], max_level: Optional[str]) -> dict:
    """The level a job carries: the run's coding preference (resolved by the proxy from the
    chat, its project, or the agent of a Try it run), capped by the step's maximum. A capped
    level says it came from the step. With no level the Mac app asks, offering no more than
    the maximum. The ids say where the Mac app saves its answer. mcpServers are the servers the
    coding agent may use, as the proxy resolved them. workspace is the folder the Mac's composer
    picked for the turn, for a step whose agent says {workspace}."""
    preference = preference or {}
    level = preference.get("level") if preference.get("level") in LEVELS else None
    source = preference.get("source") if level else "none"
    if level and max_level in LEVELS and LEVELS.index(level) > LEVELS.index(max_level):
        level, source = max_level, "step"
    return {
        "level": level,
        "source": source,
        "conversationId": preference.get("conversationId"),
        "projectId": preference.get("projectId"),
        "agentId": preference.get("agentId"),
        "mcpServers": [server for server in preference.get("mcpServers") or [] if isinstance(server, dict)],
        **({"workspace": preference["workspace"]} if isinstance(preference.get("workspace"), str) and preference["workspace"] else {}),
    }
