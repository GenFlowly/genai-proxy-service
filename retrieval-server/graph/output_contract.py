"""An LLM step's output contract ("What it gives back").

A step's config `output` lists the fields it promises:
  {key, label, type: text | number | list | choice, description?,
   choices? (choice), fields? (list of objects)}
They compile to a JSON schema the step's reply must match; each top-level
key is then written to state under its own name. `label` is for people (the
editor's tags) and never reaches the model.
"""
import json
import re

from jsonschema import Draft202012Validator

_SCALARS = {"text": {"type": "string"}, "number": {"type": "number"}}


class StepOutputError(ValueError):
    """A step's reply broke its contract twice; `path` names the field."""

    def __init__(self, step: str, path: str, problem: str):
        super().__init__(f"Gave back output that doesn't match its fields, twice: {path}: {problem}")
        self.step = step
        self.path = path
        self.problem = problem


def _field_schema(field: dict) -> dict:
    kind = field.get("type")
    if kind in _SCALARS:
        schema = dict(_SCALARS[kind])
    elif kind == "choice":
        schema = {"type": "string", "enum": list(field.get("choices") or [])}
    elif kind == "list":
        items = compile_schema(field["fields"]) if field.get("fields") else {"type": "string"}
        schema = {"type": "array", "items": items}
    else:
        raise ValueError(f"Output field '{field.get('key')}' has unknown type {kind!r}")
    if field.get("description"):
        schema["description"] = field["description"]
    return schema


def compile_schema(fields: list[dict]) -> dict:
    """The JSON schema of an object holding every field, all required."""
    return {
        "type": "object",
        "properties": {f["key"]: _field_schema(f) for f in fields},
        "required": [f["key"] for f in fields],
        "additionalProperties": False,
    }


def _path(error) -> str:
    out = ""
    for part in error.absolute_path:
        out += f"[{part}]" if isinstance(part, int) else (f".{part}" if out else str(part))
    return out or "(the reply)"


def problems(schema: dict, value) -> list[tuple[str, str]]:
    """(field path, what is wrong) for every way `value` breaks `schema`,
    in field order; empty when it matches."""
    if value is None:
        return [("(the reply)", "no JSON object was given back")]
    errors = sorted(Draft202012Validator(schema).iter_errors(value), key=lambda e: list(map(str, e.absolute_path)))
    return [(_path(e), e.message) for e in errors]


def parse_json_reply(text: str):
    """The JSON object in a plain-text reply (JSON mode), or None."""
    text = (text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-z]*\n?", "", text)
        text = re.sub(r"\n?```$", "", text).strip()
    try:
        return json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None


def json_mode_instruction(schema: dict) -> str:
    return (
        "Reply with only one JSON object, no other text, matching this JSON Schema:\n"
        + json.dumps(schema, ensure_ascii=False)
    )


def retry_instruction(found: list[tuple[str, str]]) -> str:
    listed = "\n".join(f"- {path}: {problem}" for path, problem in found[:10])
    return (
        "Your reply did not match the required format:\n"
        f"{listed}\n"
        "Reply again with every field, matching the format exactly."
    )
