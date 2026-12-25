"""Instruction templates (InstructionService.templates): the starting points
of a new instruction, read only. The proxy's are the latest of every System
instruction and every public one; the engine's are the bundled ones
(engine/reference/instructions/templates.json, versioned reference data) and
the System partition's Instructions rows, the latest of each, newest first.
The Library of public instructions is the cloud's."""
import functools
import json
from pathlib import Path

from items import instructions

BUNDLE = Path(__file__).resolve().parent.parent / "reference" / "instructions" / "templates.json"


@functools.lru_cache(maxsize=1)
def bundle() -> dict:
    """{version, templates}: the bundled templates as Instructions rows."""
    data = json.loads(BUNDLE.read_text(encoding="utf-8"))
    rows = [{**t, "creator": instructions.SYSTEM, "version": int(t.get("version") or 1)}
            for t in data.get("templates") or [] if isinstance(t, dict) and t.get("instructionId")]
    return {"version": data.get("version"), "templates": tuple(rows)}


def version():
    return bundle()["version"]


def bundled(instruction_id: str):
    """A bundled template's row, or None."""
    return next((r for r in bundle()["templates"] if r["instructionId"] == instruction_id), None)


def templates(storage, account_id: str) -> dict:
    """GET /instructions/templates."""
    rows = {r["instructionId"]: r for r in bundle()["templates"]}
    rows.update({r["instructionId"]: r for r in instructions.latest_rows(storage, instructions.SYSTEM)})
    shown = sorted(sorted(rows.values(), key=lambda r: r["instructionId"]), key=lambda r: r.get("createdAt") or "",
                   reverse=True)
    return {"instructions": [instructions.response_of(storage, account_id, r,
                                                      instructions.role_of(r, account_id)) for r in shown]}
