"""The agent's own name in its run, for the dialogs on the person's Mac that say who asks."""
from typing import Optional

# On the run config of each step that can ask something of the Mac (coding_agent.attach_names).
AGENT_NAME_KEY = "_agent_name"


def agent_name_of(node_configs: Optional[dict]) -> Optional[str]:
    """The run's agent, or None when no step carries its name (a run with no agent)."""
    return next((config[AGENT_NAME_KEY] for config in (node_configs or {}).values()
                 if isinstance(config, dict) and config.get(AGENT_NAME_KEY)), None)
