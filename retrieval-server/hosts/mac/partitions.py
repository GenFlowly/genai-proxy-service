"""What a partition holds in the sidecar's storage (UA-630): the counts the
attach offer shows, by the same rules as each kind's listing route. Jobs and
keys are Electron's and are counted there."""


def counts(storage, account_id: str) -> dict:
    from items import agents, connectors, conversations, instructions, parts

    return {
        "conversations": sum(1 for r in storage.query(account_id, conversations.TABLE) if not r.get("archivedAt")),
        "agents": sum(1 for r in storage.query(account_id, agents.TABLE) if agents._live(r)),
        "instructions": len(instructions.latest_rows(storage, account_id)),
        "parts": len({r["partId"] for r in storage.query(account_id, parts.TABLE)
                      if parts.role_of(r, account_id) == parts.OWNER}),
        "connectors": len(connectors.listing(storage, account_id)["connectors"]),
    }
