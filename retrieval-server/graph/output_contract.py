"""An LLM step's output contract ("What it gives back").

A step's config `output` lists the fields it promises:
  {key, label, type: text | number | list | choice, description?,
   choices? (choice), fields? (list of objects), ids?, audit?}
They compile to a JSON schema the step's reply must match; each top-level
key is then written to state under its own name. `label` is for people (the
editor's tags) and never reaches the model.

`ids` (a list of objects): item fields the runtime hashes, with the run's id,
into each item's `id`, so the same item in the same run always gets the same
id (a claim: its answer and its text). `audit`: the field's value is recorded
in the step's activity log, for tracing a run afterwards. In both, a blind
label ("Answer A", see graph.for_each.blind) counts as the item it stands for.
"""
import hashlib
import json
import re

from graph import messages

from jsonschema import Draft202012Validator

_SCALARS = {"text": {"type": "string"}, "number": {"type": "number"}}


class StepOutputError(ValueError):
    """A step's reply broke its contract twice; `path` names the field."""

    code = "STEP_OUTPUT_INVALID"

    def __init__(self, step: str, path: str, problem: str):
        super().__init__(messages.payload(self.code, {"path": path}, problem)["error"])
        self.step = step
        self.path = path
        self.problem = problem


_BLIND_LABEL = re.compile(r"^Answer [A-Z]\d*$")
_LABEL_IN_TEXT = re.compile(r"(?<![A-Za-z0-9])Answer [A-Z]\d*(?![A-Za-z0-9])")
_ID_LENGTH = 10


def blind_labels(scratch: dict) -> dict:
    """Label -> item for every blind key a For each step wrote in this run
    ("Answer A" -> {"vendor": ..., "model": ...})."""
    out: dict = {}
    for key, value in (scratch or {}).items():
        if (isinstance(key, str) and key.endswith("_key") and isinstance(value, dict) and value
                and all(isinstance(label, str) and _BLIND_LABEL.match(label) for label in value)):
            out.update(value)
    return out


def _named(item) -> str:
    """How a resolved label reads inside text: "openai · gpt-5.4-nano"."""
    if isinstance(item, dict) and item.get("vendor"):
        return " · ".join(str(item[k]) for k in ("vendor", "model") if item.get(k))
    return json.dumps(item, ensure_ascii=False)


def _resolved(value, labels: dict):
    if isinstance(value, str) and value in labels:
        return labels[value]
    if isinstance(value, str) and labels:
        return _LABEL_IN_TEXT.sub(lambda m: _named(labels[m.group(0)]) if m.group(0) in labels else m.group(0), value)
    if isinstance(value, list):
        return [_resolved(v, labels) for v in value]
    if isinstance(value, dict):
        return {k: _resolved(v, labels) for k, v in value.items()}
    return value


def item_id(run_id: str, parts: list) -> str:
    """A short stable id of `parts` within one run; text compares without
    case or extra spaces."""
    canon = [" ".join(p.split()).casefold() if isinstance(p, str) else json.dumps(p, sort_keys=True, ensure_ascii=False)
             for p in parts]
    digest = hashlib.sha256("\x1f".join([run_id or ""] + canon).encode()).hexdigest()
    return "c" + digest[:_ID_LENGTH]


def stamp_ids(value: dict, fields: list[dict], run_id: str, labels: dict) -> dict:
    """Gives each item of a list field with `ids` its `id`."""
    for field in fields:
        items = value.get(field["key"]) if isinstance(value, dict) else None
        if field.get("type") != "list" or not field.get("ids") or not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, dict):
                item["id"] = item_id(run_id, [_resolved(item.get(name), labels) for name in field["ids"]])
    return value


def audit_of(value: dict, fields: list[dict], labels: dict) -> dict:
    """The values of the fields marked `audit`, blind labels resolved."""
    if not isinstance(value, dict):
        return {}
    return {f["key"]: _resolved(value[f["key"]], labels) for f in fields if f.get("audit") and f["key"] in value}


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
