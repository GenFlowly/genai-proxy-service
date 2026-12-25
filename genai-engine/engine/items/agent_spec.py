"""Agents as portable specs, YAML or JSON (AgentSpecService, AgentSpecFormat,
AgentSpecActivity), specVersion 1:

- `name`, `category`, `maxRounds`, and `inputName`: the agent's name for the
  person's message, which steps still read as `{original_query}`.
- `steps`: `{id, type, name, config}`. A For each or Loop step holds its
  steps under `steps`, a Parallel step its branches under
  `branches: [{steps}]`, with the rest of their config beside them.
- `routes`: `{from, to}`, or `{from, route, type, <value>: <step>}` for a
  step that routes by a value, or `{from, type: rules, <path id>: <step>,
  __default__: <step>}` for a Route step, whose paths are in its config.
  START and END stand for the run's start and end.
- `helpers`: every helper of the account's library the steps list; a step
  names built-ins by their name (general, reviewer).
- `instructions`: name, version and text of every instruction used.

Ids hold only inside the spec. A top-level step's tool loop (a Tools step its
tool_route runs, then back) is the step's `tools` list, as in the editor;
import wires the loop back.

JSON values are Python's, with a JSON number that isn't an integer kept as
`Num` (its text as written, as kotlinx keeps a literal), so a config reads
back and writes out unchanged. YAML reads with the YAML 1.2 core schema (only
true/false are booleans), so the same spec parses to the same JSON in either
format; the YAML writer is the proxy's, byte for byte.
"""
import decimal
import json
import math
import re
from collections import deque
from dataclasses import dataclass, field as dc_field
from typing import Optional

import yaml
from yaml.composer import Composer
from yaml.constructor import SafeConstructor
from yaml.events import NodeEvent
from yaml.nodes import MappingNode, ScalarNode, SequenceNode
from yaml.parser import Parser
from yaml.reader import Reader
from yaml.resolver import BaseResolver
from yaml.scanner import Scanner

from graph.node_types import DEFAULT_OUTPUT_KEYS, NODE_KINDS
from items import agent_messages, helpers
from items.common import Refused

SPEC_VERSION = 1
MAX_SPEC_BYTES = 256 * 1024
MAX_STEPS = 200
DEFAULT_MAX_ROUNDS = 10
START = "START"
END = "END"
END_NODE = "__end__"
ANSWER = "generated_response"
LOOP_SUFFIX = "#tools"
SYSTEM = "System"
FOR_EACH, LOOP, PARALLEL = "FOR_EACH", "LOOP", "PARALLEL"
APPROVAL, TOOL_EXECUTOR, GENERATION = "APPROVAL", "TOOL_EXECUTOR", "GENERATION"
CATEGORIES = ("CONVERSATION", "CODE", "MEMORY", "TITLE_CREATOR", "INSTRUCTIONS")
STEP_ID = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,63}")
NODE_TOKEN = re.compile(r"__[st]\d+")
TOP_KEYS = ("specVersion", "name", "category", "maxRounds", "inputName", "steps", "routes", "helpers", "instructions")
TOP_LEVEL_KEY = {"routes": "routes", "maxRounds": "maxRounds", "name": "name", "category": "category"}
HELPER_KEYS = ("id", "name", "whenToUse", "vendor", "model", "tools", "maxRounds", "maxTurnTokens", "prompt",
               "instruction", "instructionVersion")
ROUTE_KEYS = ("from", "to", "route", "type", "routes")
APPROVAL_STEP_KEYS = ("show", "send_back")
CONDITION_TYPES = ("value", "bool", "list_empty", "tool_route", "rules", "approval")
STEP_FORMS = {"max_web_searches": "maxWebSearches", "similarity_threshold": "similarityThreshold",
              "max_tool_result_chars": "maxToolResultChars", "max_web_searches_hard": "maxWebSearchesHard"}
UNLISTED_TOOLS_STEP_RUNS = ["generate_pdf", "web_search", "search_knowledge_base"]
MAX_SLUG_LENGTH = 56
INPUT_NAME_MAX = 40
_ABSENT = object()
_PLACEHOLDER = re.compile(r"\{[A-Za-z][A-Za-z0-9]*\}")
SPEC_REWORDED_CODES = frozenset(
    code for code, english in agent_messages.CATALOG.items()
    if "nodeId" in _PLACEHOLDER.sub("", english) or f"'{END_NODE}'" in _PLACEHOLDER.sub("", english))
"""Codes whose own words (placeholders aside) say nodeId or '__end__', which a spec calls a step id and END."""


# ── JSON values ────────────────────────────────────────────────────────────────

class Num(float):
    """A JSON number that isn't an integer, with the text it is written as."""

    def __new__(cls, text: str):
        value = super().__new__(cls, text)
        value.text = text
        return value


def kotlin_double(x: float) -> str:
    """Double.toString: the shortest digits, plain from 1e-3 up to 1e7, else d.dddE<n>."""
    if x == 0:
        return "-0.0" if math.copysign(1.0, x) < 0 else "0.0"
    sign = "-" if x < 0 else ""
    t = decimal.Decimal(repr(abs(x))).as_tuple()
    digits, exp = "".join(map(str, t.digits)), t.exponent
    while len(digits) > 1 and digits.endswith("0"):
        digits, exp = digits[:-1], exp + 1
    e = len(digits) - 1 + exp
    if -3 <= e < 7:
        if e >= 0:
            whole = (digits + "0" * (e + 1))[:e + 1]
            return f"{sign}{whole}.{digits[e + 1:] or '0'}"
        return f"{sign}0.{'0' * (-e - 1)}{digits}"
    return f"{sign}{digits[0]}.{digits[1:] or '0'}E{e}"


def _number_text(v) -> str:
    if isinstance(v, Num):
        return v.text
    if isinstance(v, float):
        return kotlin_double(v)
    return str(v)


def _scalar_text(v) -> str:
    """A primitive as kotlinx writes it in JSON."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    return _number_text(v)


def dumps(v) -> str:
    """JsonElement.toString: compact JSON."""
    if isinstance(v, dict):
        return "{" + ",".join(f"{json.dumps(k, ensure_ascii=False)}:{dumps(x)}" for k, x in v.items()) + "}"
    if isinstance(v, list):
        return "[" + ",".join(dumps(x) for x in v) + "]"
    return _scalar_text(v)


def _pretty(v, level: int) -> str:
    pad = "  " * (level + 1)
    if isinstance(v, dict):
        if not v:
            return "{}"
        inner = ",\n".join(f"{pad}{json.dumps(k, ensure_ascii=False)}: {_pretty(x, level + 1)}" for k, x in v.items())
        return "{\n" + inner + "\n" + "  " * level + "}"
    if isinstance(v, list):
        if not v:
            return "[]"
        return "[\n" + ",\n".join(f"{pad}{_pretty(x, level + 1)}" for x in v) + "\n" + "  " * level + "]"
    return _scalar_text(v)


def _no_constant(name):
    raise ValueError(f"Unexpected JSON token: {name}")


def loads(text: str):
    """Json.parseToJsonElement: numbers that aren't integers kept as written."""
    return json.loads(text, parse_float=Num, parse_constant=_no_constant)


def content(v) -> Optional[str]:
    """JsonPrimitive.contentOrNull: text as is, a number's digits, true/false; None for null or a structure."""
    if v is None or isinstance(v, (dict, list)):
        return None
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, str):
        return v
    return _number_text(v)


def _string(obj: dict, key: str) -> Optional[str]:
    v = obj.get(key)
    return v if isinstance(v, str) else None


def _int(obj: dict, key: str) -> Optional[int]:
    """A non-string primitive as an Int (intOrNull)."""
    v = obj.get(key)
    if isinstance(v, bool) or not isinstance(v, int):
        return None
    return v if -2 ** 31 <= v < 2 ** 31 else None


def _array(v) -> list:
    return v if isinstance(v, list) else []


def _object_of(text) -> dict:
    if not isinstance(text, str):
        return {}
    try:
        value = loads(text)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def _decimal(v) -> Optional[decimal.Decimal]:
    text = content(v)
    if text is None or isinstance(v, (str, bool)):
        return None
    try:
        return decimal.Decimal(text)
    except decimal.InvalidOperation:
        return None


def same_json(a, b) -> bool:
    """Equal as data: numbers compare by value, so 1.0 and 1.00 match."""
    if isinstance(a, dict) and isinstance(b, dict):
        return set(a) == set(b) and all(same_json(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(same_json(x, y) for x, y in zip(a, b))
    if isinstance(a, (dict, list)) or isinstance(b, (dict, list)):
        return False
    if a is None or b is None:
        return a is None and b is None
    if isinstance(a, str) or isinstance(b, str):
        return isinstance(a, str) and isinstance(b, str) and a == b
    x, y = _decimal(a), _decimal(b)
    if x is not None and y is not None:
        return x == y
    return content(a) == content(b)


# ── Reading YAML and JSON ──────────────────────────────────────────────────────

class SpecSyntaxError(ValueError):
    """The text isn't valid YAML or JSON. `detail` is the parser's own words, after the message."""

    def __init__(self, code: str, line: Optional[int], params: Optional[dict] = None, detail: Optional[str] = None):
        self.code = code
        self.line = line
        self.params = params or {}
        self.detail = detail
        super().__init__(self.message())

    def message(self) -> str:
        text = agent_messages.english(self.code, self.params)
        return f"{text}: {self.detail}" if self.detail is not None else text


class ParsedSpec:
    """A spec's text as JSON, and the line each key and list item starts on (1-based)."""

    def __init__(self, root, lines: dict):
        self.root = root
        self._lines = lines

    def line_of(self, path) -> Optional[int]:
        """`path` is keys and list indexes from the root, e.g. ("steps", 2, "config")."""
        return self._lines.get(tuple(path))


class _CoreResolver(BaseResolver):
    """YAML 1.2 core schema: only true/false are booleans and only null/~ are null."""


for _tag, _pattern, _first in (
        ("bool", r"^(?:true|True|TRUE|false|False|FALSE)\Z", "tTfF"),
        ("int", r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)\Z", "-+0123456789"),
        ("float", r"^(?:[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))\Z",
         "-+0123456789."),
        ("null", r"^(?:~|null|Null|NULL)\Z", "~nN"),
        ("null", r"^\Z", [""])):
    _CoreResolver.add_implicit_resolver(f"tag:yaml.org,2002:{_tag}", re.compile(_pattern), list(_first))


class _Loader(Reader, Scanner, Parser, Composer, SafeConstructor, _CoreResolver):
    def __init__(self, stream):
        Reader.__init__(self, stream)
        Scanner.__init__(self)
        Parser.__init__(self)
        Composer.__init__(self)
        SafeConstructor.__init__(self)
        _CoreResolver.__init__(self)


def _reject_anchors(text: str) -> None:
    """Specs don't need anchors, and an alias is walked again wherever it is used:
    nested aliases make a small text expand without bound. One pass over the
    events, before composing."""
    for event in yaml.parse(text, Loader=_Loader):
        if isinstance(event, NodeEvent) and event.anchor is not None:
            raise SpecSyntaxError("AGENT_SPEC_ANCHORS_UNSUPPORTED", event.start_mark.line + 1)


def _compose(text: str):
    _reject_anchors(text)
    return yaml.compose(text, Loader=_Loader)


def _line(node) -> int:
    return node.start_mark.line + 1


def _lines(node, path: tuple, into: dict) -> None:
    if isinstance(node, MappingNode):
        for key_node, value_node in node.value:
            if not isinstance(key_node, ScalarNode):
                continue
            into[path + (key_node.value,)] = _line(key_node)
            _lines(value_node, path + (key_node.value,), into)
    elif isinstance(node, SequenceNode):
        for i, item in enumerate(node.value):
            into[path + (i,)] = _line(item)
            _lines(item, path + (i,), into)


_TAG = "tag:yaml.org,2002:"


def _scalar(node: ScalarNode):
    v = node.value
    if node.tag == _TAG + "null":
        return None
    if node.tag == _TAG + "bool":
        return v.lower() == "true"
    if node.tag == _TAG + "int":
        try:
            number = int(v[2:], 16) if v.startswith("0x") else int(v[2:], 8) if v.startswith("0o") else int(v)
        except ValueError:
            number = None
        if number is None or not -2 ** 63 <= number < 2 ** 63:
            raise SpecSyntaxError("AGENT_SPEC_NUMBER_TOO_LARGE", _line(node), {"value": v})
        return number
    if node.tag == _TAG + "float":
        try:
            number = float(v)
        except ValueError:
            number = math.inf
        if not math.isfinite(number):
            raise SpecSyntaxError("AGENT_SPEC_NUMBER_NOT_JSON", _line(node), {"value": v})
        return Num(kotlin_double(number))
    return v


def _json_of(node):
    if isinstance(node, MappingNode):
        entries = {}
        for key_node, value_node in node.value:
            if not isinstance(key_node, ScalarNode):
                raise SpecSyntaxError("AGENT_SPEC_KEY_NOT_TEXT", _line(key_node))
            if key_node.value == "<<":
                raise SpecSyntaxError("AGENT_SPEC_MERGE_KEYS_UNSUPPORTED", _line(key_node))
            if key_node.value in entries:
                raise SpecSyntaxError("AGENT_SPEC_KEY_TWICE", _line(key_node), {"key": key_node.value})
            entries[key_node.value] = _json_of(value_node)
        return entries
    if isinstance(node, SequenceNode):
        return [_json_of(item) for item in node.value]
    if isinstance(node, ScalarNode):
        return _scalar(node)
    raise SpecSyntaxError("AGENT_SPEC_VALUE_UNSUPPORTED", _line(node))


def _parse_yaml(text: str) -> ParsedSpec:
    try:
        node = _compose(text)
    except yaml.MarkedYAMLError as e:
        line = e.problem_mark.line + 1 if e.problem_mark is not None else None
        raise SpecSyntaxError("AGENT_SPEC_NOT_YAML", line, detail=str(e.problem or e))
    except yaml.YAMLError as e:
        raise SpecSyntaxError("AGENT_SPEC_NOT_YAML", None, detail=str(e))
    if node is None:
        raise SpecSyntaxError("AGENT_SPEC_EMPTY", None)
    lines: dict = {}
    _lines(node, (), lines)
    return ParsedSpec(_json_of(node), lines)


def _parse_json(text: str) -> ParsedSpec:
    try:
        root = loads(text)
    except json.JSONDecodeError as e:
        raise SpecSyntaxError("AGENT_SPEC_NOT_JSON", text[:e.pos].count("\n") + 1, detail=str(e))
    except ValueError as e:
        raise SpecSyntaxError("AGENT_SPEC_NOT_JSON", None, detail=str(e))
    lines: dict = {}
    try:
        node = _compose(text)
        if node is not None:
            _lines(node, (), lines)
    except Exception:
        lines = {}
    return ParsedSpec(root, lines)


def parse(text: str, format: Optional[str]) -> ParsedSpec:
    """AgentSpecFormat.parse. Refused 400 AGENT_SPEC_FORMAT_INVALID for a format that is neither."""
    fmt = format.strip().lower() if isinstance(format, str) else None
    if fmt == "json":
        as_json = True
    elif fmt in ("yaml", "yml"):
        as_json = False
    elif not fmt:
        as_json = text.lstrip().startswith("{")
    else:
        raise Refused(400, "AGENT_SPEC_FORMAT_INVALID")
    return _parse_json(text) if as_json else _parse_yaml(text)


# ── Writing ──────────────────────────────────────────────────────────────────

INLINE_WIDTH = 100
LIST_WIDTH = 160
"""A list of names (tools, helpers) stays on one line up to this."""
BLOCK_ITEMS = ("steps", "branches", "helpers", "instructions")
"""Lists whose items are written as blocks even when they would fit on one line."""
PLAIN = re.compile(r"[A-Za-z_][A-Za-z0-9_ ./@-]*")
NOT_PLAIN_WORDS = ("y", "n", "yes", "no", "true", "false", "on", "off", "null")


def to_json(spec: dict) -> str:
    """Pretty JSON, two-space indent, and a trailing newline."""
    return _pretty(spec, 0) + "\n"


def _is_scalar(e) -> bool:
    return not isinstance(e, (dict, list))


def _plain_safe(s: str) -> bool:
    return len(s) <= 200 and PLAIN.fullmatch(s) is not None and not s.endswith(" ") and s.lower() not in NOT_PLAIN_WORDS


def _quoted(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


def _key(k: str) -> str:
    return k if _plain_safe(k) else _quoted(k)


def _inline_scalar(e) -> str:
    if e is None:
        return "null"
    if isinstance(e, str):
        return e if _plain_safe(e) else _quoted(e)
    return content(e)


def _one_line(e) -> Optional[str]:
    if _is_scalar(e):
        return _inline_scalar(e)
    if isinstance(e, list) and all(_is_scalar(x) for x in e):
        return "[" + ", ".join(_inline_scalar(x) for x in e) + "]"
    if isinstance(e, dict) and not e:
        return "{}"
    if isinstance(e, dict) and all(_is_scalar(v) or (isinstance(v, list) and all(_is_scalar(x) for x in v))
                                   for v in e.values()):
        return "{ " + ", ".join(f"{_key(k)}: {_one_line(v)}" for k, v in e.items()) + " }"
    return None


def _iso_control(c: str) -> bool:
    return ord(c) <= 0x1F or 0x7F <= ord(c) <= 0x9F


def _literal(s: str, indent: int) -> Optional[str]:
    """A literal block (|) keeps a multi-line text readable; None when it wouldn't read back the same."""
    if "\n" not in s or "\r" in s or s.startswith(" ") or s.startswith("\t"):
        return None
    if any(_iso_control(c) and c not in "\n\t" for c in s):
        return None
    body = s.rstrip("\n")
    trailing = len(s) - len(body)
    if any(line and line.isspace() for line in body.split("\n")):
        return None
    chomp = "|-" if trailing == 0 else "|" if trailing == 1 else "|+"
    pad = " " * indent
    lines = "\n".join("" if line == "" else pad + line for line in body.split("\n"))
    return chomp + "\n" + lines + "\n" * max(trailing - 1, 0)


def _value(v, indent: int) -> Optional[str]:
    if isinstance(v, str):
        lit = _literal(v, indent + 2)
        return f" {lit}" if lit is not None else f" {_inline_scalar(v)}"
    if _is_scalar(v):
        return f" {_inline_scalar(v)}"
    if isinstance(v, list) and not v:
        return " []"
    if isinstance(v, dict) and not v:
        return " {}"
    if isinstance(v, list) and all(_is_scalar(x) for x in v):
        line = _one_line(v)
        return f" {line}" if line is not None and len(line) <= LIST_WIDTH else None
    return None


def _write_mapping(obj: dict, indent: int, first_prefix: str, out: list) -> None:
    pad = " " * indent
    for i, (k, v) in enumerate(obj.items()):
        out.append((first_prefix if i == 0 and first_prefix else pad) + _key(k) + ":")
        simple = _value(v, indent)
        if simple is not None:
            out.append(simple + "\n")
        elif isinstance(v, dict):
            out.append("\n")
            _write_mapping(v, indent + 2, "", out)
        elif isinstance(v, list):
            out.append("\n")
            _write_sequence(v, indent + 2, k in BLOCK_ITEMS, out)
        else:
            out.append(" " + _inline_scalar(v) + "\n")


def _write_sequence(arr: list, indent: int, block_items: bool, out: list) -> None:
    pad = " " * indent
    for item in arr:
        line = _one_line(item)
        if line is not None and (block_items and isinstance(item, dict) or len(line) + indent + 2 > INLINE_WIDTH + 20):
            line = None
        if isinstance(item, str) and "\n" in item:
            out.append(pad + "-" + _value(item, indent) + "\n")
        elif line is not None:
            out.append(pad + "- " + line + "\n")
        elif isinstance(item, dict):
            _write_mapping(item, indent + 2, pad + "- ", out)
        elif isinstance(item, list):
            out.append(pad + "-\n")
            _write_sequence(item, indent + 2, block_items, out)
        else:
            out.append(pad + "- " + _inline_scalar(item) + "\n")


def to_yaml(spec: dict) -> str:
    """Block YAML; plain JSON (which is YAML too) if a value wouldn't read back the same."""
    out: list = []
    _write_mapping(spec, 0, "", out)
    text = "".join(out)
    try:
        back = _parse_yaml(text).root
    except Exception:
        back = None
    return text if back is not None and same_json(back, spec) else to_json(spec)


def render(spec: dict, format: str) -> str:
    return to_json(spec) if format.lower() == "json" else to_yaml(spec)


# ── Names and shapes ─────────────────────────────────────────────────────────

def slug(name: str, separator: str) -> str:
    """"Fact checker" -> "fact_checker" ('_') or "fact-checker" ('-'), at most
    MAX_SLUG_LENGTH long so free_id's suffix still fits an import's 64."""
    s = re.sub(r"[^a-z0-9]+", separator, name.lower()).strip(separator)
    sid = f"s{separator}{s}" if s and not s[0].isalpha() else s
    return sid[:MAX_SLUG_LENGTH].rstrip(separator)


def _humanize(sid: str) -> str:
    s = re.sub(r"[_-]+", " ", sid).strip()
    return s[:1].upper() + s[1:]


def _free_id(base: str, taken, separator: str) -> str:
    if base not in taken:
        return base
    n = 2
    while f"{base}{separator}{n}" in taken:
        n += 1
    return f"{base}{separator}{n}"


def flow_members(node_type: str, config: dict) -> list:
    """The steps a For each or Loop step runs, or a Parallel step's branches, in order."""
    if node_type in (FOR_EACH, LOOP):
        return [c for c in (content(x) for x in _array(config.get("steps"))) if c is not None]
    if node_type == PARALLEL:
        return [c for b in _array(config.get("branches")) for c in (content(x) for x in _array(b)) if c is not None]
    return []


def _writes_answer(node_type, config: Optional[dict]) -> bool:
    """GraphDataFlow.writesAnswer: the step writes the run's answer, by name or by its type's default."""
    config = config or {}
    if any(isinstance(f, dict) for f in _array(config.get("output"))):
        return False
    key = config.get("output_key") if isinstance(config.get("output_key"), str) and config["output_key"].strip() else None
    return (key or DEFAULT_OUTPUT_KEYS.get(node_type)) == ANSWER


def _normalize_input_name(raw) -> Optional[str]:
    """AgentInputName.normalize: one line of single spaces, at most 40 characters; None when nothing is left."""
    if raw is None:
        return None
    return re.sub(r"\s+", " ", raw.strip())[:INPUT_NAME_MAX].rstrip() or None


def _category_of(node_types, stored: str) -> str:
    """AgentCategory.of."""
    if any(NODE_KINDS.get(t) == "coding" for t in node_types):
        return "CODE"
    return "CONVERSATION" if stored == "CODE" else stored


def _builtin_ids_by_ref() -> dict:
    """How a spec names each built-in helper: its name ("general", "reviewer"), or its id."""
    out = {}
    for b in helpers.builtins():
        out[slug(b["name"], "-")] = b["id"]
        out[b["id"]] = b["id"]
    return out


def _builtin_refs() -> list:
    return list(_builtin_ids_by_ref())


# ── Export ───────────────────────────────────────────────────────────────────

@dataclass
class _Fold:
    """A top-level step's tool loop, written as the step's `tools` list, with the
    Tools step's settings as the step's own (camelCase) forms."""
    tools_step: str
    next: str
    tools: Optional[list]
    settings: dict = dc_field(default_factory=dict)


def _tool_loops(nodes, configs, plain, conditional, inner) -> dict:
    """The tool loops a spec writes as `tools`: a Tools step only this step's
    tool_route runs, which goes back to the step and nowhere else, and holds
    nothing but the tools. Either the step lists its own tools (the loop's list
    is empty), or it's the answering step of an agent whose only Tools step this
    is and where no step lists its own: then it runs exactly the Tools step's
    list, which it can take as its own."""
    types = {n["nodeId"]: n["nodeType"] for n in nodes}
    tools_steps = [n["nodeId"] for n in nodes if n["nodeType"] == TOOL_EXECUTOR]
    any_own_list = any(NODE_KINDS.get(n["nodeType"]) == "llm" and "tools" in configs.get(n["nodeId"], {}) for n in nodes)
    folds = {}
    for c in conditional:
        if _string(c, "condition_type") != "tool_route":
            continue
        step = _string(c, "from")
        routes = c.get("routes")
        if step is None or not isinstance(routes, dict):
            continue
        loop, nxt = _string(routes, "builtin"), _string(routes, "none")
        if loop is None or nxt is None or step not in configs or loop not in configs:
            continue
        config, loop_config = configs[step], configs[loop]
        answering = _writes_answer(types.get(step), config)

        def touches(other):
            values = other.get("routes").values() if isinstance(other.get("routes"), dict) else ()
            return _string(other, "from") == loop or any(content(v) == loop for v in values)

        canonical = (set(routes) == {"builtin", "caller", "none"}
                     and _string(routes, "caller") == (END_NODE if answering else nxt)
                     and NODE_KINDS.get(types.get(step)) == "llm" and step not in inner
                     and types.get(loop) == TOOL_EXECUTOR and loop not in inner
                     and sum(1 for o in conditional if _string(o, "from") == step) == 1
                     and not any(_string(p, "from") == step for p in plain)
                     and [p for p in plain if _string(p, "from") == loop or _string(p, "to") == loop]
                     == [p for p in plain if _string(p, "from") == loop and _string(p, "to") == step][:1]
                     and not any(o is not c and touches(o) for o in conditional))
        if not canonical:
            continue
        if "tools" in config:
            if set(loop_config) == {"tools"} and not _array(loop_config["tools"]):
                folds[step] = _Fold(loop, nxt, None)
        elif answering and tools_steps == [loop] and not any_own_list and all(
                k == "tools" or k in STEP_FORMS or (k == "subagents" and not _array(v)) for k, v in loop_config.items()):
            listed = [x for x in (content(t) for t in loop_config["tools"]) if x is not None] \
                if isinstance(loop_config.get("tools"), list) else None
            tools = listed if listed is not None else list(UNLISTED_TOOLS_STEP_RUNS)
            if listed is not None and helpers.callable_helper_ids_of(config) and "spawn_agent" not in tools:
                tools = tools + ["spawn_agent"]
            folds[step] = _Fold(loop, nxt, tools, {form: loop_config[k] for k, form in STEP_FORMS.items() if k in loop_config})
    return folds


def _portable_config(config: dict, fold: Optional[_Fold], helper_refs: dict, instruction_refs: dict) -> dict:
    out = {}
    for k, v in config.items():
        if k == "helperIds":
            out[k] = [helper_refs.get(c, c) if (c := content(x)) is not None else x for x in _array(v)]
        elif k == "helper":
            c = content(v)
            out[k] = helper_refs.get(c, c) if c is not None else v
        elif k == "instruction_id":
            c = content(v)
            out[k] = instruction_refs.get((c, _int(config, "instruction_version")), c) if c is not None else v
        else:
            out[k] = v
    if fold is not None and fold.tools is not None and "tools" not in out:
        out["tools"] = list(fold.tools)
    if fold is not None:
        for form, value in fold.settings.items():
            out.setdefault(form, value)
    return out


def _helper_spec(spec_id: str, h: dict) -> dict:
    out = {"id": spec_id, "name": h["name"], "whenToUse": h.get("description") or ""}
    if h.get("vendor") is not None and "/" not in h["vendor"]:
        out["model"] = f"{h['vendor']}/{h['model'] if h.get('model') is not None else 'null'}"
    else:
        if h.get("vendor") is not None:
            out["vendor"] = h["vendor"]
        if h.get("model") is not None:
            out["model"] = h["model"]
    out["tools"] = list(h.get("tools") or [])
    for key in ("maxRounds", "maxTurnTokens", "prompt"):
        if h.get(key) is not None:
            out[key] = h[key]
    return out


def _export_helpers(storage, account_id: str, helper_ids: list):
    refs, specs, embedded = {}, [], []
    builtin_refs = _builtin_refs()
    by_id = {b["id"]: b for b in helpers.builtins()}
    for helper_id in dict.fromkeys(helper_ids):
        if helper_id in by_id:
            refs[helper_id] = slug(by_id[helper_id]["name"], "-")
            continue
        h = helpers.find_visible(storage, account_id, helper_id)
        if h is None:
            continue
        spec_id = _free_id(slug(h["name"], "-") or "helper", set(refs.values()) | set(builtin_refs), "-")
        refs[helper_id] = spec_id
        embedded.append(h)
        specs.append(_helper_spec(spec_id, h))
    return specs, refs, embedded


def _instruction_rows(storage, account_id: str, instruction_id: str) -> list:
    """The instruction's version rows: the partition's, else System's (the proxy reads them by id)."""
    for owner in dict.fromkeys((account_id, SYSTEM)):
        rows = storage.query(owner, "Instructions", prefix=f"{instruction_id}#")
        if rows:
            return rows
    return []


def _row_version(row: dict) -> int:
    try:
        return int(row.get("version") or 1)
    except (TypeError, ValueError):
        return 1


def _export_instructions(storage, account_id: str, refs: list):
    """Each (instruction, pinned version or latest) once."""
    ids, by_version, specs = {}, {}, []
    for instruction_id, pinned in dict.fromkeys(refs):
        rows = _instruction_rows(storage, account_id, instruction_id)
        version = pinned if pinned is not None else (max(_row_version(r) for r in rows) if rows else None)
        if version is None:
            continue
        if (instruction_id, version) in by_version:
            ids[(instruction_id, pinned)] = by_version[(instruction_id, version)]
            continue
        row = next((r for r in rows if _row_version(r) == version), None)
        if row is None:
            continue
        spec_id = _free_id(slug(row.get("name") or "", "-") or "instruction", set(by_version.values()), "-")
        by_version[(instruction_id, version)] = spec_id
        ids[(instruction_id, pinned)] = spec_id
        specs.append({"id": spec_id, "name": row.get("name") or "", "version": version,
                      "text": row.get("instructions") or ""})
    return specs, ids


def _conditional_route(c: dict, ref) -> dict:
    routes = c.get("routes") if isinstance(c.get("routes"), dict) else {}
    kind = _string(c, "condition_type") or "bool"
    out = {"from": ref(_string(c, "from"))}
    if kind not in ("rules", "approval") and _string(c, "condition_key") is not None:
        out["route"] = _string(c, "condition_key")
    if kind != "value":
        out["type"] = kind
    targets = {k: ref(content(v) or "") for k, v in routes.items()}
    if any(k in ROUTE_KEYS for k in targets):
        out["routes"] = targets
    else:
        out.update(targets)
    return out


def _targets_of(route: dict) -> list:
    if isinstance(route.get("to"), str):
        return [route["to"]]
    values = route["routes"] if isinstance(route.get("routes"), dict) else {k: v for k, v in route.items() if k not in ROUTE_KEYS}
    return [c for c in (content(v) for v in values.values()) if c is not None]


def _export_of(storage, account_id: str, agent: dict):
    """The agent (an AgentResponse) as a spec, and the node each of its step ids
    stands for ("<step>#tools" for a step's tool loop)."""
    nodes = agent["nodes"]
    by_id = {n["nodeId"]: n for n in nodes}
    configs = {n["nodeId"]: _object_of(n.get("config")) for n in nodes}
    edges = _object_of(agent.get("edges"))
    plain = [e for e in _array(edges.get("edges")) if isinstance(e, dict)]
    conditional = [e for e in _array(edges.get("conditional_edges")) if isinstance(e, dict)]
    inner = {m for n in nodes for m in flow_members(n["nodeType"], configs[n["nodeId"]])}
    folds = _tool_loops(nodes, configs, plain, conditional, inner)
    hidden = {f.tools_step for f in folds.values()}
    top = [n for n in nodes if n["nodeId"] not in inner and n["nodeId"] not in hidden]

    walk = []

    def visit(node_id):
        walk.append(node_id)
        n = by_id.get(node_id)
        if n is not None:
            for m in flow_members(n["nodeType"], configs[node_id]):
                visit(m)

    for n in top:
        visit(n["nodeId"])
    spec_ids: dict = {}
    for node_id in walk:
        name = by_id[node_id]["name"] if node_id in by_id else ""
        spec_ids[node_id] = _free_id(slug(name, "_") or "step", set(spec_ids.values()), "_")

    def ref(target):
        return END if target == END_NODE else spec_ids.get(target, target)

    helper_specs, helper_refs, embedded = _export_helpers(
        storage, account_id, [h for node_id in walk if node_id in configs for h in helpers.helper_ids_of(configs[node_id])])
    instruction_refs = []
    for node_id in walk:
        c = configs[node_id]
        if _string(c, "instruction_id") is not None:
            instruction_refs.append((_string(c, "instruction_id"), _int(c, "instruction_version")))
    instruction_refs += [(h["instructionId"], h.get("instructionVersion")) for h in embedded if h.get("instructionId")]
    instruction_specs, instruction_ids = _export_instructions(storage, account_id, instruction_refs)

    def step_json(node_id):
        n = by_id[node_id]
        config = configs[node_id]
        step = {"id": spec_ids[node_id], "type": n["nodeType"], "name": n["name"]}
        if n["nodeType"] in (FOR_EACH, LOOP):
            step.update({k: v for k, v in config.items() if k != "steps"})
            step["steps"] = [step_json(m) for m in flow_members(n["nodeType"], config)]
        elif n["nodeType"] == PARALLEL:
            step.update({k: v for k, v in config.items() if k != "branches"})
            step["branches"] = [{"steps": [step_json(m) for m in (content(x) for x in _array(b)) if m is not None]}
                                for b in _array(config.get("branches"))]
        else:
            own = config
            if n["nodeType"] == APPROVAL:
                own = {k: (ref(content(v)) if k in APPROVAL_STEP_KEYS and content(v) is not None else v)
                       for k, v in config.items()}
            portable = _portable_config(own, folds.get(node_id), helper_refs, instruction_ids)
            if portable:
                step["config"] = portable
        return step

    routes = [{"from": START, "to": ref(agent["entryPoint"])}]
    outgoing: dict = {}
    for e in plain:
        frm = _string(e, "from")
        if frm is None or frm in hidden:
            continue
        outgoing.setdefault(frm, []).append({"from": ref(frm), "to": ref(_string(e, "to") or END_NODE)})
    for c in conditional:
        frm = _string(c, "from")
        if frm is None:
            continue
        fold = folds.get(frm)
        outgoing.setdefault(frm, []).append({"from": ref(frm), "to": ref(fold.next)} if fold is not None
                                            else _conditional_route(c, ref))
    seen = set()
    queue = deque([agent["entryPoint"]])
    while queue:
        node_id = queue.popleft()
        if node_id in seen:
            continue
        seen.add(node_id)
        for r in outgoing.get(node_id, []):
            routes.append(r)
            for t in _targets_of(r):
                found = next((nid for nid, sid in spec_ids.items() if sid == t), None)
                if found is not None:
                    queue.append(found)
    for n in nodes:
        if n["nodeId"] not in seen:
            routes.extend(outgoing.get(n["nodeId"], []))

    helper_entries = []
    for i, spec in enumerate(helper_specs):
        h = embedded[i]
        ref_id = instruction_ids.get((h["instructionId"], h.get("instructionVersion"))) if h.get("instructionId") else None
        if ref_id is None:
            helper_entries.append(spec)
            continue
        helper_entries.append({**spec, "instruction": ref_id,
                               **({"instructionVersion": h["instructionVersion"]} if h.get("instructionVersion") is not None
                                  else {})})

    spec = {"specVersion": SPEC_VERSION, "name": agent["name"], "category": (agent.get("category") or "").lower(),
            "maxRounds": agent["maxIterations"]}
    if agent.get("inputName") is not None:
        spec["inputName"] = agent["inputName"]
    spec["steps"] = [step_json(n["nodeId"]) for n in top]
    spec["routes"] = routes
    spec["helpers"] = helper_entries
    spec["instructions"] = instruction_specs
    step_ids = {sid: nid for nid, sid in spec_ids.items()}
    step_ids.update({f"{spec_ids[step]}{LOOP_SUFFIX}": fold.tools_step for step, fold in folds.items() if step in spec_ids})
    return spec, step_ids


def export_with_ids(storage, account_id: str, graph_id: str):
    """The saved agent as a spec, with the node each step id stands for. Refused 404 when unknown."""
    from items import agents

    return _export_of(storage, account_id, agents.get_agent(storage, account_id, graph_id))


def export_spec(storage, account_id: str, graph_id: str) -> dict:
    """The agent as a spec, without ids or account data."""
    return export_with_ids(storage, account_id, graph_id)[0]


def spec_of(storage, account_id: str, graph: dict):
    """An editor's graph (EditorGraph), saved or not, as a spec and its step ids."""
    stored = graph.get("category")
    asked = stored.upper() if isinstance(stored, str) and stored.upper() in CATEGORIES else "CONVERSATION"
    agent = {"graphId": "", "name": graph["name"], "isDefault": False, "entryPoint": graph["entryPoint"],
             "maxIterations": graph["maxIterations"], "inputName": graph.get("inputName"), "edges": graph["edges"],
             "nodes": [{"nodeId": n["nodeId"], "nodeType": n["nodeType"], "name": n["name"], "config": n["config"]}
                       for n in graph["nodes"]],
             "category": _category_of([n["nodeType"] for n in graph["nodes"]], asked)}
    return _export_of(storage, account_id, agent)


# ── Check and import ─────────────────────────────────────────────────────────

@dataclass
class _Step:
    spec_id: str
    node_id: str
    type: str
    name: str
    config: dict
    path: tuple
    loop_of: Optional[str] = None
    """For a Tools step import adds: the step whose loop it runs."""


@dataclass
class _Helper:
    spec_id: str
    request: dict
    instruction_ref: Optional[str]
    line: Optional[int]


@dataclass
class _Instruction:
    spec_id: str
    name: str
    text: str
    line: Optional[int]


@dataclass
class _Plan:
    name: str
    category: str
    max_rounds: int
    input_name: Optional[str]
    steps: list
    entry: str
    edges: dict
    helpers: list
    instructions: list


@dataclass
class _Checked:
    issues: list
    readable_keys: dict
    plan: Optional[_Plan]
    warnings: list = dc_field(default_factory=list)


def _generation_config_problem(config: dict) -> Optional[str]:
    """Why the config doesn't decode as a GenerationNodeConfig (kotlinx's words, first line); None when it does."""
    def wrong(key, expected):
        return f"Unexpected JSON token: expected {expected} for '{key}' at path: $.{key}"

    def is_int(v):
        return isinstance(v, int) and not isinstance(v, (bool, float)) and -2 ** 31 <= v < 2 ** 31

    if "instruction_id" not in config:
        return ("Field 'instruction_id' is required for type with serial name "
                "'com.genflowly.models.GenerationNodeConfig', but it was missing at path: $")
    for key, nullable in (("instruction_id", False), ("input_template", False), ("output_format", False),
                          ("thinking_level", True)):
        if key in config and not (isinstance(config[key], str) or (nullable and config[key] is None)):
            return wrong(key, "a string")
    for key in ("instruction_version", "max_tokens"):
        if key in config and not (config[key] is None or is_int(config[key])):
            return wrong(key, "a whole number")
    preference = config.get("model_preference")
    if preference is not None and not (isinstance(preference, dict) and isinstance(preference.get("vendor"), str)
                                       and isinstance(preference.get("model"), str)):
        return wrong("model_preference", "{vendor, model}")
    return None


class _Reader:
    """Reads a parsed spec into a plan, collecting every issue on its line."""

    def __init__(self, parsed: ParsedSpec, builtins: list):
        self.parsed = parsed
        self.builtins = builtins
        self.issues: list = []
        self.bad_types: set = set()
        self.steps: list = []
        self.by_spec_id: dict = {}
        self.route_paths: list = []

    def spec_id_of(self, node_id: str) -> str:
        step = next((s for s in self.steps if s.node_id == node_id), None)
        if step is None:
            return node_id
        return step.loop_of or step.spec_id

    def line_of(self, path) -> Optional[int]:
        p = tuple(path)
        while True:
            line = self.parsed.line_of(p)
            if line is not None:
                return line
            if not p:
                return None
            p = p[:-1]

    def issue(self, path, code: str, params: Optional[dict] = None, *, step_id=None, field=None, detail=None) -> None:
        found = agent_messages.issue(step_id, field, code, params, self.line_of(path))
        if detail is not None:
            found = {**found, "message": f"{found['message']}: {detail}"}
        self.issues.append(found)

    def in_spec_terms(self, i: dict) -> dict:
        """A validator issue in the spec's words, on the line of the step or field it is about."""
        step_id = self.spec_id_of(i["stepId"]) if i.get("stepId") is not None else None
        f = i.get("field")
        field = {"nodeType": "type", "maxIterations": "maxRounds", "edges": "routes", "entryPoint": "routes"}.get(f, f)

        def spec_terms(text):
            return NODE_TOKEN.sub(lambda m: self.spec_id_of(m.group(0)), text).replace(f"'{END_NODE}'", END) \
                .replace("nodeId", "step id")

        message = spec_terms(i["message"])
        code = i.get("code") if i.get("code") not in SPEC_REWORDED_CODES else None
        params = {k: spec_terms(v) for k, v in i["params"].items()} if i.get("params") is not None and code is not None \
            else None
        step = self.by_spec_id.get(step_id) if step_id is not None else None
        if step is None:
            line = self.line_of((TOP_LEVEL_KEY.get(field) or field or "",))
        elif field == "routes":
            path = next((p for sid, p in self.route_paths if sid == step_id), None)
            line = (self.line_of(path) if path is not None else None) or self.line_of(step.path)
        elif field in ("config", "tools"):
            line = self.line_of(step.path + ("config",))
        elif field is not None:
            line = self.parsed.line_of(step.path + (field,)) or self.parsed.line_of(step.path + ("config",)) \
                or self.line_of(step.path)
        else:
            line = self.line_of(step.path)
        return {"stepId": step_id, "field": field, "message": message, "line": line, "code": code, "params": params}

    def read(self) -> Optional[_Plan]:
        from items import agents

        root = self.parsed.root
        if not isinstance(root, dict):
            self.issue((), "AGENT_SPEC_NOT_MAPPING")
            return None
        for key in root:
            if key not in TOP_KEYS:
                self.issue((key,), "AGENT_SPEC_KEY_UNKNOWN", {"key": key, "keys": ", ".join(TOP_KEYS)})
        version = _int(root, "specVersion")
        if version is None:
            self.issue(("specVersion",), "AGENT_SPEC_VERSION_MISSING", {"version": SPEC_VERSION})
        elif version > SPEC_VERSION:
            self.issue(("specVersion",), "AGENT_SPEC_VERSION_TOO_NEW", {"version": version, "supported": SPEC_VERSION})
        elif version < 1:
            self.issue(("specVersion",), "AGENT_SPEC_VERSION_INVALID", {"version": version})
        name = _string(root, "name")
        name = name.strip() if name is not None else None
        if not name:
            self.issue(("name",), "AGENT_SPEC_NAME_MISSING", field="name")
        category = "CONVERSATION"
        if "category" in root:
            value = content(root["category"])
            value = value.strip().upper() if value is not None else None
            if value in CATEGORIES:
                category = value
            else:
                self.issue(("category",), "AGENT_SPEC_CATEGORY_INVALID",
                           {"allowed": ", ".join(c.lower() for c in CATEGORIES)}, field="category")
        max_rounds = DEFAULT_MAX_ROUNDS
        if "maxRounds" in root:
            rounds = _int(root, "maxRounds")
            if rounds is None:
                self.issue(("maxRounds",), "AGENT_SPEC_MAX_ROUNDS_NOT_INTEGER", field="maxRounds")
            else:
                max_rounds = rounds
        input_name = _normalize_input_name(content(root.get("inputName")))

        instructions = self.read_instructions(root.get("instructions", _ABSENT))
        spec_helpers = self.read_helpers(root.get("helpers", _ABSENT), {i.spec_id for i in instructions})
        steps = root.get("steps")
        if not isinstance(steps, list) or not steps:
            self.issue(("steps",), "AGENT_SPEC_STEPS_MISSING")
            return None
        self.read_steps(steps, ("steps",))
        step_types = [s.type for s in self.steps]
        if category == "CODE" and not any(NODE_KINDS.get(t) == "coding" for t in step_types):
            self.issue(("category",), "AGENT_CATEGORY_CODE_NEEDS_CODING_STEP", field="category")
        self.resolve_approval_steps()
        if len(self.steps) > MAX_STEPS:
            self.issue(("steps",), "AGENT_SPEC_TOO_MANY_STEPS", {"count": len(self.steps), "max": MAX_STEPS})
        self.check_references({h.spec_id for h in spec_helpers}, {i.spec_id for i in instructions},
                              agents.reads_request_variables(category))
        read = self.read_routes(root.get("routes"))
        if read is None:
            return None
        entry, plain, conditional = read
        self.wire_tool_loops(plain, conditional)
        return _Plan(name=name or "", category=_category_of(step_types, category), max_rounds=max_rounds,
                     input_name=input_name, steps=list(self.steps), entry=entry,
                     edges={"edges": plain, "conditional_edges": conditional}, helpers=spec_helpers,
                     instructions=instructions)

    def resolve_approval_steps(self) -> None:
        """An Approval step's `show` and `send_back` name steps by spec id; a run needs their node ids."""
        for step in self.steps:
            if step.type != APPROVAL:
                continue
            resolved = {}
            for key, value in step.config.items():
                target = value if isinstance(value, str) else None
                if key not in APPROVAL_STEP_KEYS or target is None:
                    resolved[key] = value
                elif target in self.by_spec_id:
                    resolved[key] = self.by_spec_id[target].node_id
                else:
                    self.issue(step.path + ("config", key), "AGENT_SPEC_APPROVAL_STEP_UNKNOWN",
                               {"stepId": step.spec_id, "key": key, "target": target}, step_id=step.spec_id, field=key)
                    resolved[key] = value
            step.config = resolved

    def read_steps(self, arr: list, base: tuple) -> list:
        """Reads `arr` into steps (flows' own steps after them) and returns their node ids."""
        out = []
        for i, obj in enumerate(arr):
            path = base + (i,)
            if not isinstance(obj, dict):
                self.issue(path, "AGENT_SPEC_STEP_NOT_MAPPING")
                continue
            spec_id = _string(obj, "id")
            spec_id = spec_id.strip() if spec_id is not None else None
            if not spec_id:
                self.issue(path, "AGENT_SPEC_STEP_ID_MISSING")
                continue
            if not STEP_ID.fullmatch(spec_id) or spec_id in (START, END):
                self.issue(path + ("id",), "AGENT_SPEC_STEP_ID_INVALID", {"stepId": spec_id}, step_id=spec_id, field="id")
            elif spec_id in self.by_spec_id:
                self.issue(path + ("id",), "AGENT_SPEC_STEP_ID_DUPLICATE", {"stepId": spec_id}, step_id=spec_id, field="id")
                continue
            kind = (_string(obj, "type") or "").strip()
            node_id = f"__s{len(self.steps) + 1}"
            if kind not in NODE_KINDS:
                self.issue(path + ("type",), "AGENT_SPEC_STEP_TYPE_UNKNOWN",
                           {"stepId": spec_id, "type": kind, "allowed": ", ".join(NODE_KINDS)}, step_id=spec_id, field="type")
                self.bad_types.add(node_id)
            name = (_string(obj, "name") or "").strip() or _humanize(spec_id)
            step = _Step(spec_id, node_id, kind, name, {}, path)
            self.steps.append(step)
            self.by_spec_id[spec_id] = step

            config = {}
            if kind in (FOR_EACH, LOOP, PARALLEL):
                if isinstance(obj.get("config"), dict):
                    config.update(obj["config"])
                config.update({k: v for k, v in obj.items() if k not in ("id", "type", "name", "config", "steps", "branches")})
                if kind == PARALLEL:
                    branches = obj.get("branches") if isinstance(obj.get("branches"), list) else None
                    if branches is None:
                        self.issue(path, "AGENT_SPEC_BRANCHES_MISSING", {"stepId": spec_id}, step_id=spec_id, field="branches")
                    read = []
                    for b, branch in enumerate(branches or []):
                        inner = branch.get("steps") if isinstance(branch, dict) and isinstance(branch.get("steps"), list) \
                            else None
                        if inner is None:
                            self.issue(path + ("branches", b), "AGENT_SPEC_BRANCH_STEPS_MISSING", {"stepId": spec_id},
                                       step_id=spec_id, field="branches")
                        read.append(self.read_steps(inner or [], path + ("branches", b, "steps")))
                    config["branches"] = read
                else:
                    inner = obj.get("steps") if isinstance(obj.get("steps"), list) else None
                    if inner is None:
                        self.issue(path, "AGENT_SPEC_FLOW_STEPS_MISSING", {"stepId": spec_id}, step_id=spec_id, field="steps")
                    config["steps"] = self.read_steps(inner or [], path + ("steps",))
            else:
                for key in obj:
                    if key not in ("id", "type", "name", "config"):
                        self.issue(path + (key,), "AGENT_SPEC_STEP_KEY_UNKNOWN", {"stepId": spec_id, "key": key},
                                   step_id=spec_id, field=key)
                if "config" in obj:
                    if isinstance(obj["config"], dict):
                        config.update(obj["config"])
                    else:
                        self.issue(path + ("config",), "AGENT_SPEC_STEP_CONFIG_NOT_MAPPING", {"stepId": spec_id},
                                   step_id=spec_id, field="config")
            step.config = config
            out.append(step.node_id)
        return out

    def read_instructions(self, el) -> list:
        if not isinstance(el, list):
            if el is not _ABSENT:
                self.issue(("instructions",), "AGENT_SPEC_INSTRUCTIONS_NOT_LIST")
            return []
        seen, out = set(), []
        for i, obj in enumerate(el):
            path = ("instructions", i)
            if not isinstance(obj, dict):
                self.issue(path, "AGENT_SPEC_INSTRUCTION_NOT_MAPPING")
                continue
            for key in obj:
                if key not in ("id", "name", "version", "text"):
                    self.issue(path + (key,), "AGENT_SPEC_INSTRUCTION_KEY_UNKNOWN", {"key": key})
            sid = (_string(obj, "id") or "").strip()
            name = (_string(obj, "name") or "").strip()
            text = _string(obj, "text")
            if not sid or not STEP_ID.fullmatch(sid):
                self.issue(path + ("id",), "AGENT_SPEC_INSTRUCTION_ID_INVALID")
            elif sid in seen:
                self.issue(path + ("id",), "AGENT_SPEC_INSTRUCTION_ID_DUPLICATE", {"instructionId": sid})
            else:
                seen.add(sid)
                if not name:
                    self.issue(path + ("name",), "AGENT_SPEC_INSTRUCTION_NAME_MISSING", {"instructionId": sid})
                elif text is None or not text.strip():
                    self.issue(path + ("text",), "AGENT_SPEC_INSTRUCTION_TEXT_MISSING", {"instructionId": sid})
                elif "version" in obj and (_int(obj, "version") or 0) < 1:
                    self.issue(path + ("version",), "AGENT_SPEC_INSTRUCTION_VERSION_INVALID", {"instructionId": sid})
                else:
                    out.append(_Instruction(sid, name, text, self.line_of(path)))
        return out

    def read_helpers(self, el, instruction_ids: set) -> list:
        if not isinstance(el, list):
            if el is not _ABSENT:
                self.issue(("helpers",), "AGENT_SPEC_HELPERS_NOT_LIST")
            return []
        seen, out = set(), []
        for i, obj in enumerate(el):
            path = ("helpers", i)
            if not isinstance(obj, dict):
                self.issue(path, "AGENT_SPEC_HELPER_NOT_MAPPING")
                continue
            for key in obj:
                if key not in HELPER_KEYS:
                    self.issue(path + (key,), "AGENT_SPEC_HELPER_KEY_UNKNOWN", {"key": key, "keys": ", ".join(HELPER_KEYS)})
            sid = (_string(obj, "id") or "").strip()
            if not sid or not STEP_ID.fullmatch(sid):
                self.issue(path + ("id",), "AGENT_SPEC_HELPER_ID_INVALID")
                continue
            if sid in self.builtins:
                self.issue(path + ("id",), "AGENT_SPEC_HELPER_ID_BUILT_IN", {"helperId": sid})
            if sid in seen:
                self.issue(path + ("id",), "AGENT_SPEC_HELPER_ID_DUPLICATE", {"helperId": sid})
            seen.add(sid)
            if "vendor" in obj:
                vendor, model = _string(obj, "vendor"), _string(obj, "model")
            else:
                m = _string(obj, "model")
                vendor, model = (m.split("/", 1)[0], m.split("/", 1)[1]) if m is not None and "/" in m else (None, m)
            instruction_ref = _string(obj, "instruction")
            if instruction_ref is not None and instruction_ref not in instruction_ids:
                self.issue(path + ("instruction",), "AGENT_SPEC_HELPER_INSTRUCTION_UNKNOWN",
                           {"helperId": sid, "instructionId": instruction_ref})
            request = {"name": _string(obj, "name") or "", "description": _string(obj, "whenToUse") or "",
                       "prompt": _string(obj, "prompt"), "instructionId": None,
                       "instructionVersion": _int(obj, "instructionVersion"), "vendor": vendor, "model": model,
                       "tools": [c for c in (content(t) for t in _array(obj.get("tools"))) if c is not None],
                       "maxRounds": _int(obj, "maxRounds"), "maxTurnTokens": _int(obj, "maxTurnTokens")}
            for problem in helpers.profile_problems(request):
                found = agent_messages.issue(None, None, problem.code, problem.params, self.line_of(path))
                self.issues.append({**found, "message": f"Helper '{sid}': {found['message']}"})
            out.append(_Helper(sid, request, instruction_ref, self.line_of(path)))
        return out

    def check_references(self, helper_ids: set, instruction_ids: set, instruction_required: bool) -> None:
        """Helper and instruction names a step uses are the spec's (or a built-in)."""
        named = ", ".join(b for b in self.builtins if not b.startswith("HLP_"))
        for step in self.steps:
            path = step.path + ("config",)
            for ref in helpers.helper_ids_of(step.config):
                if ref not in helper_ids and ref not in self.builtins:
                    self.issue(path + ("helperIds",), "AGENT_SPEC_STEP_HELPER_UNKNOWN",
                               {"stepId": step.spec_id, "helperId": ref, "builtIns": named},
                               step_id=step.spec_id, field="config")
            ref = _string(step.config, "instruction_id")
            if ref is not None and ref not in instruction_ids:
                self.issue(path + ("instruction_id",), "AGENT_SPEC_STEP_INSTRUCTION_UNKNOWN",
                           {"stepId": step.spec_id, "instructionId": ref}, step_id=step.spec_id, field="config")
            if step.type == GENERATION and (instruction_required or step.config.get("instruction_id") is not None):
                problem = _generation_config_problem(step.config)
                if problem is not None:
                    self.issue(path, "AGENT_SPEC_STEP_GENERATION_CONFIG_INVALID", {"stepId": step.spec_id},
                               step_id=step.spec_id, field="config", detail=problem)

    def target(self, value, path, frm, route_value, from_step) -> Optional[str]:
        """`route_value` is the value a route by value goes on; None for a plain route."""
        params = {"from": frm, **({"value": route_value} if route_value is not None else {})}
        step_id = from_step.spec_id if from_step is not None else None
        if value is None:
            code = "AGENT_SPEC_ROUTE_TARGET_MISSING" if route_value is None else "AGENT_SPEC_ROUTE_VALUE_TARGET_MISSING"
            self.issue(path, code, params, step_id=step_id, field="routes")
            return None
        if value == END:
            return END_NODE
        if value in self.by_spec_id:
            return self.by_spec_id[value].node_id
        code = "AGENT_SPEC_ROUTE_TARGET_UNKNOWN" if route_value is None else "AGENT_SPEC_ROUTE_VALUE_TARGET_UNKNOWN"
        self.issue(path, code, {**params, "target": value}, step_id=step_id, field="routes")
        return None

    def read_routes(self, el):
        if not isinstance(el, list):
            self.issue(("routes",), "AGENT_SPEC_ROUTES_MISSING")
            return None
        entry = None
        plain, conditional = [], []
        for i, obj in enumerate(el):
            path = ("routes", i)
            if not isinstance(obj, dict):
                self.issue(path, "AGENT_SPEC_ROUTE_NOT_MAPPING")
                continue
            frm = _string(obj, "from")
            from_step = self.by_spec_id.get(frm) if frm is not None else None
            if frm != START and from_step is None:
                if frm is None:
                    self.issue(path, "AGENT_SPEC_ROUTE_FROM_MISSING")
                else:
                    self.issue(path, "AGENT_SPEC_ROUTE_FROM_UNKNOWN", {"from": frm})
                continue
            if from_step is not None:
                self.route_paths.append((from_step.spec_id, path))
            by_value = "route" in obj or "type" in obj or isinstance(obj.get("routes"), dict)
            if not by_value:
                for key in obj:
                    if key not in ("from", "to"):
                        self.issue(path + (key,), "AGENT_SPEC_ROUTE_KEY_UNEXPECTED", {"key": key})
                to = self.target(_string(obj, "to"), path, frm, None, from_step)
                if to is None:
                    continue
                if frm == START:
                    if entry is not None:
                        self.issue(path, "AGENT_SPEC_START_ROUTE_TWICE")
                    else:
                        entry = to
                else:
                    plain.append({"from": from_step.node_id, "to": to})
                continue
            if from_step is None:
                self.issue(path, "AGENT_SPEC_START_ROUTE_BY_VALUE")
                continue
            kind = _string(obj, "type")
            kind = "value" if kind is None else kind
            if kind not in CONDITION_TYPES:
                self.issue(path + ("type",), "AGENT_SPEC_ROUTE_TYPE_INVALID", {"allowed": ", ".join(CONDITION_TYPES)},
                           step_id=from_step.spec_id, field="routes")
            key = _string(obj, "route") if kind not in ("rules", "approval") else None
            if key is None and kind not in ("tool_route", "rules", "approval"):
                self.issue(path, "AGENT_SPEC_ROUTE_KEY_MISSING", step_id=from_step.spec_id, field="routes")
            values = obj["routes"] if isinstance(obj.get("routes"), dict) else {k: v for k, v in obj.items()
                                                                               if k not in ROUTE_KEYS}
            routes = {}
            for value, t in values.items():
                found = self.target(content(t), path, frm, value, from_step)
                if found is not None:
                    routes[value] = found
            edge = {"from": from_step.node_id}
            if key is not None:
                edge["condition_key"] = key
            edge["condition_type"] = kind
            edge["routes"] = routes
            conditional.append(edge)
        if entry is None:
            self.issue(("routes",), "AGENT_SPEC_ENTRY_MISSING", field="routes")
            return None
        return entry, plain, conditional

    def wire_tool_loops(self, plain: list, conditional: list) -> None:
        """A top-level LLM step that lists tools gets its tool loop back."""
        in_flow = {m for s in self.steps for m in flow_members(s.type, s.config)}
        for step in list(self.steps):
            tools = step.config.get("tools")
            if not isinstance(tools, list) or not tools or step.node_id in in_flow or NODE_KINDS.get(step.type) != "llm":
                continue
            own = [c for c in conditional if _string(c, "from") == step.node_id]
            if any(_string(c, "condition_type") == "tool_route" for c in own):
                continue
            if own:
                path = next((p for sid, p in self.route_paths if sid == step.spec_id), step.path)
                self.issue(path, "AGENT_SPEC_TOOL_STEP_ROUTED_BY_VALUE", {"stepId": step.spec_id},
                           step_id=step.spec_id, field="routes")
                continue
            nxt = next((_string(e, "to") for e in plain if _string(e, "from") == step.node_id), None) or END_NODE
            names = {s.name for s in self.steps}
            n = 1
            while ("Tools" if n == 1 else f"Tools {n}") in names:
                n += 1
            loop = _Step(step.spec_id, f"__t{sum(1 for s in self.steps if s.loop_of is not None) + 1}", TOOL_EXECUTOR,
                         "Tools" if n == 1 else f"Tools {n}", {"tools": []}, step.path, loop_of=step.spec_id)
            self.steps.append(loop)
            plain[:] = [e for e in plain if _string(e, "from") != step.node_id]
            plain.append({"from": loop.node_id, "to": step.node_id})
            answering = _writes_answer(step.type, step.config)
            conditional.append({"from": step.node_id, "condition_key": "tool_calls", "condition_type": "tool_route",
                                "routes": {"builtin": loop.node_id, "caller": END_NODE if answering else nxt, "none": nxt}})


def _check(storage, account_id: str, text: str, format, new_agent: bool) -> _Checked:
    """`new_agent`: the spec is checked to become a new agent, so a tool a step
    lists that the account doesn't have is an issue, as its save would find; an
    editor's spec (its steps' saved lists unknown here) keeps it a warning, and
    its save decides."""
    from items import agent_validation, agents

    size = len(text.encode("utf-8"))
    if size > MAX_SPEC_BYTES:
        return _Checked([agent_messages.issue(None, None, "AGENT_SPEC_TOO_LARGE",
                                              {"size": size // 1024, "max": MAX_SPEC_BYTES // 1024})], {}, None)
    try:
        parsed = parse(text, format)
    except SpecSyntaxError as e:
        found = agent_messages.issue(None, None, e.code, e.params, e.line)
        return _Checked([{**found, "message": e.message()}], {}, None)
    reader = _Reader(parsed, _builtin_refs())
    plan = reader.read()
    if plan is None:
        return _Checked(reader.issues, {}, None)

    configs = {s.node_id: dumps(s.config) for s in plan.steps}
    result = agent_validation.check(
        node_ids=[s.node_id for s in plan.steps], node_type_by_id={s.node_id: s.type for s in plan.steps},
        entry_point=plan.entry, edges_json=dumps(plan.edges), max_iterations=plan.max_rounds,
        name=plan.name or None, is_default=False, is_only_graph=False, node_patch_configs=configs,
        node_configs=configs, request_variables=agents.reads_request_variables(plan.category),
        tool_names=agents.known_tool_names(storage, account_id), node_names={s.node_id: s.name for s in plan.steps},
        stored_configs={} if new_agent else None)
    issues = reader.issues + [reader.in_spec_terms(i) for i in result["issues"]
                              if not (i.get("field") == "nodeType" and i.get("stepId") in reader.bad_types)
                              and i.get("code") != "AGENT_CONDITIONAL_EDGE_TYPE_INVALID"]
    loops = {s.node_id for s in plan.steps if s.loop_of is not None}
    readable = {reader.spec_id_of(node_id): [{**k, "sourceStepId": reader.spec_id_of(k["sourceStepId"])
                                              if k.get("sourceStepId") is not None else None} for k in keys]
                for node_id, keys in result["readableKeys"].items() if node_id not in loops}
    return _Checked(issues, readable, plan, [reader.in_spec_terms(w) for w in result.get("warnings") or []])


@dataclass
class _Resolved:
    id: str
    version: int
    latest: int


def _matching_instruction(storage, account_id: str, si: _Instruction) -> Optional[_Resolved]:
    """The account's (or a System) instruction with this name whose text, at some version, is the spec's."""
    rows = [(r, account_id) for r in storage.query(account_id, "Instructions") if r.get("creator") == account_id]
    rows += [(r, SYSTEM) for r in storage.query(SYSTEM, "Instructions")]
    matches = [(r, owner) for r, owner in rows if r.get("name") == si.name and r.get("instructions") == si.text]
    if not matches:
        return None
    row, owner = max(matches, key=lambda m: (m[0].get("creator") == account_id, _row_version(m[0])))
    version = _row_version(row)
    held = [_row_version(r) for r in storage.query(owner, "Instructions", prefix=f"{row['instructionId']}#")]
    return _Resolved(row["instructionId"], version, max(held) if held else version)


def _account_config(config: dict, helper_ids: dict, instructions: dict) -> dict:
    """A step's config with the account's helper and instruction ids in place of the spec's."""
    out = {}
    ref = _string(config, "instruction_id")
    instruction = instructions.get(ref) if ref is not None else None
    for k, v in config.items():
        if k == "helperIds":
            out[k] = [helper_ids.get(c, c) if (c := content(x)) is not None else x for x in _array(v)]
        elif k == "helper":
            c = content(v)
            out[k] = helper_ids.get(c, c) if c is not None else v
        elif k == "instruction_id":
            out[k] = instruction.id if instruction is not None else v
        elif k == "instruction_version":
            out[k] = instruction.version if instruction is not None else v
        else:
            out[k] = v
    if instruction is not None and "instruction_version" not in out and instruction.version != instruction.latest:
        out["instruction_version"] = instruction.version
    return out


def _with_instruction(request: dict, instruction: Optional[_Resolved]) -> dict:
    return {**request, "instructionId": instruction.id if instruction is not None else None,
            "instructionVersion": (instruction.version if instruction is not None else None)
            if request.get("instructionVersion") is not None else None}


def _editor_graph(storage, account_id: str, plan: _Plan, step_ids: dict):
    """The plan as the editor's graph, using only helpers and instructions the account has."""
    from items import agents

    issues = []
    instructions = {}
    for si in plan.instructions:
        match = _matching_instruction(storage, account_id, si)
        if match is not None:
            instructions[si.spec_id] = match
        else:
            issues.append(agent_messages.issue(None, "instructions", "AGENT_SPEC_INSTRUCTION_NOT_IN_ACCOUNT",
                                               {"name": si.name}, si.line))
    library = helpers.library(storage, account_id)
    helper_ids = _builtin_ids_by_ref()
    for sh in plan.helpers:
        candidate = helpers.from_request(_with_instruction(sh.request, instructions.get(sh.instruction_ref)
                                                           if sh.instruction_ref else None))
        match = next((h for h in library if helpers.same_helper(h, candidate)), None)
        if match is not None:
            helper_ids[sh.spec_id] = match["id"]
        else:
            issues.append(agent_messages.issue(None, "helpers", "AGENT_SPEC_HELPER_NOT_IN_LIBRARY",
                                               {"name": sh.request["name"].strip()}, sh.line))
    if issues:
        return None, issues

    stored_types = agents.stored_node_types(storage, account_id, list(step_ids.values()))
    taken = set(step_ids.values())
    kept = set()
    fresh = [0]

    def new_id():
        while True:
            fresh[0] += 1
            candidate = f"new-{fresh[0]}"
            if candidate not in taken:
                taken.add(candidate)
                return candidate

    node_ids = {}
    for s in plan.steps:
        keep = step_ids.get(f"{s.loop_of}{LOOP_SUFFIX}" if s.loop_of else s.spec_id)
        if keep is not None and stored_types.get(keep) in (None, s.type) and keep not in kept:
            kept.add(keep)
        else:
            keep = None
        node_ids[s.node_id] = keep if keep is not None else new_id()
    graph = {"name": plan.name, "category": plan.category, "maxIterations": plan.max_rounds,
             "inputName": plan.input_name, "entryPoint": node_ids[plan.entry],
             "edges": agents.remap_edges(dumps(plan.edges), node_ids),
             "nodes": [{"nodeId": node_ids[s.node_id], "nodeType": s.type, "name": s.name,
                        "config": agents.remap_config(s.type, dumps(_account_config(s.config, helper_ids, instructions)),
                                                      node_ids)}
                       for s in plan.steps],
             "layout": None}
    return graph, []


def validate(storage, account_id: str, text: str, format=None, step_ids: Optional[dict] = None) -> dict:
    """AgentSpecCheckResponse: every issue with the spec (none when it can be imported)
    and what each step can read. Writes nothing. With `step_ids` (an editor's: the
    node each step id stood for) a valid spec also comes back as the editor's graph,
    with those nodes kept and the account's own helpers and instructions; a helper
    or instruction the account doesn't have yet is an issue, since only an import
    creates it."""
    checked = _check(storage, account_id, text, format, new_agent=step_ids is None)
    if checked.issues or step_ids is None:
        return {"valid": not checked.issues, "issues": checked.issues, "readableKeys": checked.readable_keys,
                "graph": None, "warnings": checked.warnings}
    graph, issues = _editor_graph(storage, account_id, checked.plan, step_ids)
    return {"valid": not issues, "issues": issues, "readableKeys": checked.readable_keys, "graph": graph,
            "warnings": checked.warnings}


def _prepare(storage, account_id: str, text: str, format):
    """Checks the spec, creates the instructions and helpers the account lacks, and
    builds the create request. Raises agent_validation.Invalid with every issue."""
    from items import agent_validation

    checked = _check(storage, account_id, text, format, new_agent=True)
    if checked.issues:
        raise agent_validation.Invalid(checked.issues)
    plan = checked.plan
    created_instructions, reused_instructions = [], []
    instructions = {}
    for si in plan.instructions:
        match = _matching_instruction(storage, account_id, si)
        if match is not None:
            reused_instructions.append(si.name)
        else:
            made = _create_instruction(storage, account_id, si)
            created_instructions.append(made["name"])
            match = _Resolved(made["id"], int(made["version"]), int(made["version"]))
        instructions[si.spec_id] = match

    created_helpers, reused_helpers = [], []
    library = helpers.library(storage, account_id)
    helper_ids = _builtin_ids_by_ref()
    for sh in plan.helpers:
        req = _with_instruction(sh.request, instructions.get(sh.instruction_ref) if sh.instruction_ref else None)
        candidate = helpers.from_request(req)
        match = next((h for h in library if helpers.same_helper(h, candidate)), None)
        if match is not None:
            helper_ids[sh.spec_id] = match["id"]
            reused_helpers.append(match["name"])
        else:
            made = helpers.create(storage, account_id, {**req, "name": helpers.free_name(candidate["name"], library)})
            library.append(made)
            helper_ids[sh.spec_id] = made["id"]
            created_helpers.append(made["name"])

    request = {"name": plan.name, "maxIterations": plan.max_rounds, "entryPoint": plan.entry, "edges": dumps(plan.edges),
               "layout": None, "inputName": plan.input_name, "isDefault": False, "category": plan.category,
               "nodes": [{"tempId": s.node_id, "nodeType": s.type, "name": s.name,
                          "config": dumps(_account_config(s.config, helper_ids, instructions))} for s in plan.steps]}
    return request, created_helpers, reused_helpers, created_instructions, reused_instructions


def _create_instruction(storage, account_id: str, si: _Instruction) -> dict:
    """InstructionService.createInstruction for an instruction the spec carries: a new one, its text as v1."""
    from items import instructions

    return instructions.create(storage, account_id, {"instruction": si.text, "instructionName": si.name})


def import_spec(storage, account_id: str, text: str, format=None, *, author_id: str) -> dict:
    """ImportAgentResponse: checks the spec, creates the instructions and helpers it
    needs (an account helper with the same name and config is reused, one with the
    same name but another config gets "Name (2)"), then the agent. Raises
    agent_validation.Invalid with every issue; nothing is written."""
    from items import agents

    request, created_helpers, reused_helpers, created_instructions, reused_instructions = \
        _prepare(storage, account_id, text, format)
    agent = agents.create_graph_agent(storage, account_id, request, author_id=author_id, reason=agents.IMPORTED)
    return {"agent": agent, "helpersCreated": created_helpers, "helpersReused": reused_helpers,
            "instructionsCreated": created_instructions, "instructionsReused": reused_instructions}


def create_request(storage, account_id: str, text: str, format=None) -> dict:
    """AgentSpecService.importRequest: the CreateGraphAgentRequest of the spec's agent,
    its helpers and instructions created or reused as an import does, without the agent."""
    return _prepare(storage, account_id, text, format)[0]


def template_request(text: str, storage=None) -> dict:
    """A System template as the CreateGraphAgentRequest that creates it, its steps
    under their spec ids. Its helpers and instructions are built-ins, so nothing is
    written. Raises agent_validation.Invalid when the template has issues."""
    if storage is None:
        import ports

        storage = ports.installed("storage")
    return _prepare(storage, SYSTEM, text, "yaml")[0]


def render_snapshot(storage, account_id: str, snapshot) -> str:
    """An agent version's snapshot (an EditorGraph) as YAML spec text."""
    from items import agents

    graph = agents.decode_editor_graph(json.loads(snapshot) if isinstance(snapshot, str) else snapshot)
    return render(spec_of(storage, account_id, graph)[0], "yaml")


# ── Requests (AgentSpecActivity) ─────────────────────────────────────────────

def _bad() -> Refused:
    return Refused(400, "INVALID_REQUEST_FORMAT")


def _spec_request(body):
    """AgentSpecRequest: spec, format?, stepIds?."""
    if not isinstance(body, dict) or not isinstance(body.get("spec"), str):
        raise _bad()
    fmt = body.get("format")
    step_ids = body.get("stepIds")
    if fmt is not None and not isinstance(fmt, str):
        raise _bad()
    if step_ids is not None and not (isinstance(step_ids, dict) and all(isinstance(v, str) for v in step_ids.values())):
        raise _bad()
    return body["spec"], fmt, step_ids


def render_request(storage, account_id: str, body) -> dict:
    """POST /agents/spec {graph, format}: AgentSpecRenderResponse. Writes nothing."""
    from items import agents

    if not isinstance(body, dict):
        raise _bad()
    fmt = body.get("format", "yaml")
    if not isinstance(fmt, str):
        raise _bad()
    graph = agents.decode_editor_graph(body.get("graph"))
    fmt = fmt.lower()
    if fmt not in ("yaml", "json"):
        raise Refused(400, "AGENT_SPEC_FORMAT_INVALID")
    spec, step_ids = spec_of(storage, account_id, graph)
    return {"spec": render(spec, fmt), "stepIds": step_ids}


def check_request(storage, account_id: str, body) -> dict:
    """POST /agents/check {graph}: AgentValidationResponse for the editor's agent, saved or not."""
    from items import agents

    if not isinstance(body, dict):
        raise _bad()
    return agents.validation_of_draft(storage, account_id, agents.decode_editor_graph(body.get("graph")))


def validate_request(storage, account_id: str, body) -> dict:
    """POST /agents/validate {spec, format?, stepIds?}: AgentSpecCheckResponse."""
    text, fmt, step_ids = _spec_request(body)
    return validate(storage, account_id, text, fmt, step_ids)


def import_request(storage, account_id: str, body, *, author_id: str) -> dict:
    """POST /agents/import {spec, format?}: ImportAgentResponse; a spec with issues
    raises agent_validation.Invalid (400 AgentValidationErrorResponse)."""
    text, fmt, _ = _spec_request(body)
    return import_spec(storage, account_id, text, fmt, author_id=author_id)


def export(storage, account_id: str, graph_id: str, format=None) -> dict:
    """GET /agents/{graphId}/export?format=yaml|json: the spec text, its content type
    and the attachment's file name. Refused 400 for another format, 404 for an unknown agent."""
    fmt = format.lower() if isinstance(format, str) else "yaml"
    if fmt not in ("yaml", "json"):
        raise Refused(400, "AGENT_SPEC_FORMAT_INVALID")
    spec = export_spec(storage, account_id, graph_id)
    name = slug(spec["name"] if isinstance(spec.get("name"), str) else "", "-") or "agent"
    return {"text": render(spec, fmt), "contentType": "application/json" if fmt == "json" else "application/yaml",
            "filename": f"{name}.agent.{fmt}"}
