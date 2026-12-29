"""A fake of run_events for tests of a run's workflow."""
import json
from unittest.mock import patch

import run_events


def append_through(publish):
    """run_events.append that writes each event through `publish(run_id, event, terminal)`, one after the other."""
    async def append(run_id, events, terminal=False):
        seq = 0
        for n, event in enumerate(events, start=1):
            seq = await publish(run_id, json.loads(event), terminal=terminal and n == len(events))
        return seq

    return append


def published_through(publish):
    """run_events with every event written through `publish`, as append_through does."""
    return patch.multiple(run_events, publish=publish, append=append_through(publish))
