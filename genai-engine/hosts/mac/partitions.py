"""What a partition holds in the sidecar's storage (UA-630): the counts the
attach offer and the removal question show, by the same rules as each kind's
listing route, and its coding jobs. Keys are Electron's and are counted there."""


def counts(storage, account_id: str) -> dict:
    from items import agents, connectors, conversations, instructions, parts, projects

    return {
        "conversations": sum(1 for r in storage.query(account_id, conversations.TABLE) if not r.get("archivedAt")),
        "projects": len(storage.query(account_id, projects.TABLE)),
        "agents": sum(1 for r in storage.query(account_id, agents.TABLE) if agents._live(r)),
        "instructions": len(instructions.latest_rows(storage, account_id)),
        "parts": len({r["partId"] for r in storage.query(account_id, parts.TABLE)
                      if parts.role_of(r, account_id) == parts.OWNER}),
        "connectors": len(connectors.listing(storage, account_id)["connectors"]),
        "jobs": storage.db.conn().execute("SELECT COUNT(*) FROM coding_jobs WHERE account_id = ?", (account_id,)).fetchone()[0],
    }
