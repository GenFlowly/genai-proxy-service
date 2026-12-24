"""An agent's rules (the proxy's GraphValidationService and GraphDataFlow, rule
numbers and all): the same issues in the same order, codes, params, English,
warnings and readableKeys as the cloud. Configs and edges are JSON text, read
the way kotlinx reads them (`_parse`)."""
import math
import re
import unicodedata
from typing import Callable, Optional

from graph.node_types import DEFAULT_OUTPUT_KEYS, NODE_KINDS
from items import agent_messages

ANSWER = "generated_response"
END = "__end__"
OTHERWISE = "__default__"
APPROVED = "approved"
NOT_APPROVED = "not_approved"
CHANGES = "changes"
CODING_KIND = "coding"

BOOLEAN_CONDITION_TYPES = ("bool", "list_empty")
CONDITION_TYPES = ("bool", "list_empty", "value", "tool_route", "rules", "approval")
ROUTE_OPS = ("is", "is_not", "contains", "not_contains", "is_empty", "is_not_empty", "greater_than", "less_than")
ROUTE_OPS_WITHOUT_VALUE = ("is_empty", "is_not_empty")
ROUTE_NUMBER_OPS = ("greater_than", "less_than")
CODING_AGENTS = ("claude-code", "codex", "opencode")
CODING_LEVELS = ("read", "edit", "edit_and_run")
CODING_TIME_LIMIT_MINUTES = (1, 60)
APPROVAL_ROUNDS = (1, 5)
OUTPUT_TYPES = ("text", "number", "list", "choice")

STEP_WHOLE_NUMBERS = {
    "llm": {
        "max_tokens": (16, 200_000),
        "max_rounds": (1, 100),
        "max_turn_tokens": (0, 2_000_000),
        "compaction_threshold_tokens": (1_000, 1_000_000),
        "maxToolResultChars": (500, 200_000),
        "maxWebSearchesHard": (1, 20),
    },
    "tools": {
        "max_tool_result_chars": (500, 200_000),
        "max_web_searches_hard": (1, 20),
    },
}
STEP_NUMBERS = {"memory": {"recall_recency_weight": (0.0, 5.0), "recall_half_life_days": (0.1, 3650.0)}}
STEP_TEXTS = {"llm": ("compaction_model", "helper")}

VENDOR_LABELS = {
    "openai": "OpenAI", "anthropic": "Anthropic", "gemini": "Google Gemini", "xai": "xAI",
    "mistral": "Mistral", "moonshot": "Moonshot", "deepseek": "DeepSeek",
}
LEGACY_VENDORS = {"OPENAI": "openai", "CLAUDE": "anthropic", "GEMINI": "gemini"}

BUILTIN_LABELS = {"original_query": "Prompt", "current_date": "Today's date"}
BUILTINS = frozenset(BUILTIN_LABELS) | frozenset({
    "query", "context", "chunks_text", "web_context", "rewritten_query", "customer_id", "client",
    "data_type", "request_source", "query_intent", "needs_rewrite", "llm_provider", "llm_model",
    "request_system_prompt", "memories_block", "web_search_answer", "turn_id", "agent_depth", "error",
    "loop_pass", "item_index",
})
WRITTEN_LABELS = {"memories": "Memories", "human_response": "Person's reply", "loop_capped": "Loop hit its cap",
                  "coding_result": "Coding agent's answer", "approved": "Approved text", "approval": "Approval"}

_OUTPUT_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_STEP_ID = re.compile(r"(?:Node|Step) '([^']+)'")
_PLACEHOLDER = re.compile(r"\{(\w+(?:\.\w+)*)\}", re.ASCII)
_SECTION = re.compile(r"\{\?(\w+)\}(.*?)\{/\1\}", re.ASCII | re.DOTALL)
_REQUEST_VARIABLE = re.compile(r"\{\{\s*\w+\s*\}\}", re.ASCII)
_DIGITS = r"[0-9]+"
_EXP = rf"[eE][+-]?{_DIGITS}"
_HEX = r"[0-9a-fA-F]"
_JAVA_DOUBLE = re.compile(
    rf"[\x00-\x20]*[+-]?(NaN|Infinity|(((({_DIGITS})(\.)?(({_DIGITS})?)({_EXP})?)|(\.({_DIGITS})({_EXP})?)|"
    rf"(((0[xX]{_HEX}+(\.)?)|(0[xX]{_HEX}*\.{_HEX}+))[pP][+-]?{_DIGITS}))[fFdD]?))[\x00-\x20]*")


class Invalid(Exception):
    """GraphValidationException: an agent that can't be saved, with every issue."""

    def __init__(self, issues: list):
        super().__init__(" ".join(i["message"] for i in issues))
        self.issues = issues


class Malformed(ValueError):
    """A failure the proxy's validator lets escape as a bare IllegalArgumentException (an
    edges blob of the wrong shape, read where no rule catches it). The proxy answers it 400
    INVALID_REQUEST with this text as the detail."""

    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


class _Failure(Exception):
    """An IllegalArgumentException inside a rule, uncoded (kotlinx's own) unless _Coded."""

    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


class _Coded(_Failure):
    """InvalidInputException: a message code and its params."""

    def __init__(self, code: str, **params):
        self.code = code
        self.params = params
        super().__init__(agent_messages.english(code, params))


def _require(condition: bool, code: str, **params) -> None:
    if not condition:
        raise _Coded(code, **params)


def _issue_of(step_id, field, failure: _Failure) -> dict:
    if isinstance(failure, _Coded):
        return agent_messages.issue(step_id, field, failure.code, failure.params)
    return agent_messages.plain_issue(step_id, field, failure.message)


def _step_id_in(message: str) -> Optional[str]:
    m = _STEP_ID.match(message)
    return m.group(1) if m else None


# ── JSON as kotlinx reads it ─────────────────────────────────────────────────

class Lit:
    """A JSON primitive that isn't a string (a number, true, false), as written."""
    __slots__ = ("content",)

    def __init__(self, content: str):
        self.content = content

    def __eq__(self, other):
        return isinstance(other, Lit) and other.content == self.content

    def __hash__(self):
        return hash(self.content)

    def __repr__(self):
        return f"Lit({self.content!r})"


class _Null:
    """JSON null (kotlinx's JsonNull, a primitive whose content is "null"); Python None is a missing key."""
    __slots__ = ()

    def __repr__(self):
        return "JNULL"


JNULL = _Null()

_WS, _OTHER, _STRING, _ESC, _COMMA, _COLON, _BEGIN_OBJ, _END_OBJ, _BEGIN_LIST, _END_LIST, _INVALID, _EOF = range(12)
_TOKENS = {" ": _WS, "\t": _WS, "\n": _WS, "\r": _WS, '"': _STRING, "\\": _ESC, ",": _COMMA, ":": _COLON,
           "{": _BEGIN_OBJ, "}": _END_OBJ, "[": _BEGIN_LIST, "]": _END_LIST}
_ESCAPES = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}


def _token(ch: str) -> int:
    t = _TOKENS.get(ch)
    if t is not None:
        return t
    return _INVALID if ord(ch) < 0x20 else _OTHER


class _Reader:
    """kotlinx's JsonTreeReader over a StringJsonLexer (not lenient, no trailing commas)."""

    def __init__(self, source: str):
        self.s = source
        self.pos = 0

    def fail(self, why: str):
        raise _Failure(f"Unexpected JSON token at offset {self.pos}: {why}")

    def skip(self) -> int:
        while self.pos < len(self.s) and self.s[self.pos] in " \t\n\r":
            self.pos += 1
        return self.pos

    def peek(self) -> int:
        i = self.skip()
        return _EOF if i >= len(self.s) else _token(self.s[i])

    def next(self) -> int:
        i = self.skip()
        if i >= len(self.s):
            return _EOF
        self.pos += 1
        return _token(self.s[i])

    def expect(self, token: int):
        if self.next() != token:
            self.fail("unexpected token")

    def can_consume_value(self) -> bool:
        i = self.skip()
        return i < len(self.s) and self.s[i] not in "}]:,"

    def string(self) -> str:
        self.expect(_STRING)
        out, s, i, surrogates = [], self.s, self.pos, False
        while True:
            if i >= len(s):
                self.fail("EOF")
            c = s[i]
            if c == '"':
                break
            if c != "\\":
                out.append(c)
                i += 1
                continue
            if i + 1 >= len(s):
                self.fail("Expected escape sequence to continue, got EOF")
            e = s[i + 1]
            if e == "u":
                digits = s[i + 2:i + 6]
                if len(digits) < 4 or any(d not in "0123456789abcdefABCDEF" for d in digits):
                    self.fail("Invalid toHexChar char")
                code = int(digits, 16)
                surrogates = surrogates or 0xD800 <= code <= 0xDFFF
                out.append(chr(code))
                i += 6
                continue
            if e not in _ESCAPES:
                self.fail(f"Invalid escaped char '{e}'")
            out.append(_ESCAPES[e])
            i += 2
        self.pos = i + 1
        text = "".join(out)
        if surrogates:
            text = text.encode("utf-16-be", "surrogatepass").decode("utf-16-be", "surrogatepass")
        return text

    def literal(self) -> str:
        start = self.skip()
        i = start
        while i < len(self.s) and _token(self.s[i]) == _OTHER:
            i += 1
        self.pos = i
        return self.s[start:i]

    def read(self):
        token = self.peek()
        if token == _STRING:
            return self.string()
        if token == _OTHER:
            text = self.literal()
            return JNULL if text == "null" else Lit(text)
        if token == _BEGIN_OBJ:
            return self.read_object()
        if token == _BEGIN_LIST:
            return self.read_array()
        self.fail("Cannot read Json element")

    def read_object(self) -> dict:
        self.expect(_BEGIN_OBJ)
        last = _BEGIN_OBJ
        if self.peek() == _COMMA:
            self.fail("Unexpected leading comma")
        result = {}
        while self.can_consume_value():
            key = self.string()
            self.expect(_COLON)
            result[key] = self.read()
            last = self.next()
            if last == _END_OBJ:
                break
            if last != _COMMA:
                self.fail("Expected end of the object or comma")
        if last == _BEGIN_OBJ:
            self.expect(_END_OBJ)
        elif last == _COMMA:
            self.fail("Trailing comma before the end of JSON object")
        return result

    def read_array(self) -> list:
        last = self.next()
        if self.peek() == _COMMA:
            self.fail("Unexpected leading comma")
        result = []
        while self.can_consume_value():
            result.append(self.read())
            last = self.next()
            if last not in (_COMMA, _END_LIST):
                self.fail("Expected end of the array or comma")
        if last == _BEGIN_LIST:
            self.expect(_END_LIST)
        elif last == _COMMA:
            self.fail("Trailing comma before the end of JSON array")
        return result


def _parse(text: str):
    """Json.parseToJsonElement: raises _Failure (a SerializationException) on bad JSON."""
    reader = _Reader(text)
    try:
        element = reader.read()
    except RecursionError:
        raise _Failure("JSON nested too deeply") from None
    if reader.next() != _EOF:
        reader.fail("Expected EOF after parsing")
    return element


def _parse_object(text: Optional[str]) -> Optional[dict]:
    """`runCatching { parseToJsonElement(it) as? JsonObject }.getOrNull()`."""
    if text is None:
        return None
    try:
        element = _parse(text)
    except _Failure:
        return None
    return element if isinstance(element, dict) else None


def _class_of(element) -> str:
    if isinstance(element, dict):
        return "JsonObject"
    if isinstance(element, list):
        return "JsonArray"
    return "JsonNull" if element is JNULL else "JsonLiteral"


def _not_a(element, what: str) -> _Failure:
    return _Failure(f"Element class kotlinx.serialization.json.{_class_of(element)} is not a {what}")


def _json_object(element) -> dict:
    if isinstance(element, dict):
        return element
    raise _not_a(element, "JsonObject")


def _json_array(element) -> list:
    if isinstance(element, list):
        return element
    raise _not_a(element, "JsonArray")


def _json_primitive(element):
    if _is_primitive(element):
        return element
    raise _not_a(element, "JsonPrimitive")


def _is_primitive(element) -> bool:
    return isinstance(element, (str, Lit)) or element is JNULL


def _content(primitive) -> str:
    if isinstance(primitive, str):
        return primitive
    return "null" if primitive is JNULL else primitive.content


def _content_or_null(element) -> Optional[str]:
    """`(element as? JsonPrimitive)?.contentOrNull`."""
    if not _is_primitive(element) or element is JNULL:
        return None
    return _content(element)


def _text(element) -> Optional[str]:
    """`(element as? JsonPrimitive)?.takeIf { it.isString }?.content`."""
    return element if isinstance(element, str) else None


def _wrap64(n: int) -> int:
    return (n + 2 ** 63) % 2 ** 64 - 2 ** 63


def _numeric_literal(content: str) -> Optional[int]:
    """StringJsonLexer(content).consumeNumericLiteral(), None where it fails."""
    s, i = content, 0
    while i < len(s) and s[i] in " \t\n\r":
        i += 1
    if i >= len(s):
        return None
    quoted = s[i] == '"'
    if quoted:
        i += 1
        if i == len(s):
            return None
    start = i
    acc = exp = 0
    negative = exp_positive = has_exp = False
    while i != len(s):
        ch = s[i]
        if ch in "eE" and not has_exp:
            if i == start:
                return None
            exp_positive = has_exp = True
            i += 1
            continue
        if ch in "-+" and has_exp:
            if i == start:
                return None
            exp_positive = ch == "+"
            i += 1
            continue
        if ch == "-":
            if i != start:
                return None
            negative = True
            i += 1
            continue
        if _token(ch) != _OTHER:
            break
        i += 1
        if not "0" <= ch <= "9":
            return None
        digit = ord(ch) - 48
        if has_exp:
            exp = _wrap64(exp * 10 + digit)
            continue
        acc = _wrap64(acc * 10 - digit)
        if acc > 0:
            return None
    if start == i or (negative and start == i - 1):
        return None
    if quoted and (i >= len(s) or s[i] != '"'):
        return None
    if has_exp:
        try:
            scale = 10.0 ** (exp if exp_positive else -exp)
        except OverflowError:
            scale = math.inf
        value = float(acc) * scale
        if value != value or value > float(2 ** 63 - 1) or value < float(-2 ** 63) or math.floor(value) != value:
            return None
        acc = max(-2 ** 63, min(2 ** 63 - 1, int(value)))
    if negative:
        return acc
    return -acc if acc != -2 ** 63 else None


def _int_or_null(element) -> Optional[int]:
    """`(element as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull`."""
    if not _is_primitive(element) or isinstance(element, str):
        return None
    n = _numeric_literal(_content(element))
    return n if n is not None and -2 ** 31 <= n <= 2 ** 31 - 1 else None


def _to_double_or_null(text: str) -> Optional[float]:
    """Kotlin's String.toDoubleOrNull (Java's Double.valueOf grammar)."""
    if not _JAVA_DOUBLE.fullmatch(text):
        return None
    s = text.strip("".join(chr(c) for c in range(0x21)))
    sign = -1.0 if s.startswith("-") else 1.0
    body = s[1:] if s[:1] in "+-" else s
    if body == "NaN":
        return math.nan
    if body == "Infinity":
        return sign * math.inf
    if body[-1] in "fFdD":
        body = body[:-1]
    if body[:2] in ("0x", "0X"):
        try:
            return sign * float.fromhex(body)
        except OverflowError:
            return sign * math.inf
    return sign * float(body)


def _double_or_null(element) -> Optional[float]:
    """`(element as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull`."""
    if not _is_primitive(element) or isinstance(element, str):
        return None
    return _to_double_or_null(_content(element))


def _quoted(text: str) -> str:
    out = ['"']
    for ch in text:
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif ord(ch) < 0x20:
            out.append({"\t": "\\t", "\b": "\\b", "\n": "\\n", "\r": "\\r", "\f": "\\f"}.get(ch, f"\\u{ord(ch):04x}"))
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _json_text(element) -> str:
    """JsonElement.toString()."""
    if isinstance(element, dict):
        return "{" + ",".join(f"{_quoted(k)}:{_json_text(v)}" for k, v in element.items()) + "}"
    if isinstance(element, list):
        return "[" + ",".join(_json_text(v) for v in element) + "]"
    if isinstance(element, str):
        return _quoted(element)
    return _content(element)


# ── Kotlin's text helpers ────────────────────────────────────────────────────

def _is_ws(ch: str) -> bool:
    return ch in "\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f" or unicodedata.category(ch) in ("Zs", "Zl", "Zp")


def _trim(text: str) -> str:
    start, end = 0, len(text)
    while start < end and _is_ws(text[start]):
        start += 1
    while end > start and _is_ws(text[end - 1]):
        end -= 1
    return text[start:end]


def _blank(text: Optional[str]) -> bool:
    return text is None or all(_is_ws(ch) for ch in text)


def _first_upper(text: str) -> str:
    return text[:1].upper() + text[1:]


def _sorted(keys) -> list:
    """Kotlin's String order: by UTF-16 code unit."""
    return sorted(keys, key=lambda k: k.encode("utf-16-be", "surrogatepass"))


def _plain(n: float) -> str:
    """0.1 as "0.1", 5.0 as "5"."""
    return str(int(n)) if n % 1.0 == 0.0 else repr(n)


def _humanize(key: str) -> str:
    return _first_upper(_trim(key.replace("_", " ")))


# ── What a step writes ───────────────────────────────────────────────────────

def output_key_of(node_type: Optional[str], config: Optional[dict]) -> Optional[str]:
    """The key an LLM step without output fields writes: its output_key, or its type's
    default from the shared step-types file (a GENERATION step gives the answer). None
    when the step has output fields, which name their own keys."""
    output = (config or {}).get("output")
    if isinstance(output, list) and any(isinstance(f, dict) for f in output):
        return None
    key = _text((config or {}).get("output_key"))
    if key is not None and not _blank(key):
        return key
    return DEFAULT_OUTPUT_KEYS.get(node_type)


def writes_answer(node_type: Optional[str], config: Optional[dict]) -> bool:
    return output_key_of(node_type, config) == ANSWER


# ── Public API ───────────────────────────────────────────────────────────────

def validate_agent_update(**kwargs) -> None:
    """Raise Invalid with every issue when the proposed agent has any (the arguments are check's)."""
    result = check(**kwargs)
    if result["issues"]:
        raise Invalid(result["issues"])


def check(*, node_ids, node_type_by_id, entry_point, edges_json, max_iterations, name, is_default,
          is_only_graph, node_patch_configs, node_configs=None, request_variables=False,
          tool_names=None, node_names=None, stored_configs=None) -> dict:
    """Every issue with the agent (none when it is valid), what each step can read, and the
    warnings: {"issues", "readableKeys", "warnings"}. Raises Malformed where the proxy throws."""
    try:
        return _check(list(node_ids), dict(node_type_by_id), entry_point, edges_json, max_iterations, name,
                      is_default, is_only_graph, dict(node_patch_configs), dict(node_configs or {}),
                      bool(request_variables), None if tool_names is None else set(tool_names),
                      dict(node_names or {}), None if stored_configs is None else dict(stored_configs))
    except _Failure as e:
        raise Malformed(e.message) from None


def response(result: dict) -> dict:
    """AgentValidationResponse."""
    return {"valid": not result["issues"], "issues": result["issues"], "readableKeys": result["readableKeys"],
            "warnings": result["warnings"]}


def error_body(issues: list) -> dict:
    """AgentValidationErrorResponse: every issue, and the first as `error` with its code and params."""
    first = issues[0]
    return {"error": first["message"], "issues": issues, "code": first["code"], "params": first["params"]}


def _result(issues, readable_keys, warnings) -> dict:
    return {"issues": issues, "readableKeys": readable_keys, "warnings": warnings}


def _check(node_ids, node_type_by_id, entry_point, edges_json, max_iterations, name, is_default, is_only_graph,
           node_patch_configs, node_configs, request_variables, tool_names, node_names, stored_configs) -> dict:
    issues: list = []
    warnings: list = []

    def collect(step_id, field, rule: Callable[[], None]):
        try:
            rule()
        except _Failure as e:
            issues.append(_issue_of(step_id if step_id is not None else _step_id_in(e.message), field, e))

    node_id_set = dict.fromkeys(node_ids)

    def name_of(node_id: str) -> str:
        named = node_names.get(node_id)
        named = _trim(named) if named is not None else None
        return named if named else node_id

    collect(None, "name", lambda: _validate_name(name))
    collect(None, "maxIterations", lambda: _require(
        1 <= max_iterations <= 100, "AGENT_MAX_ITERATIONS_OUT_OF_RANGE", maxIterations=max_iterations))
    collect(None, "isDefault", lambda: _require(
        not (is_default is False and is_only_graph), "AGENT_ONLY_GRAPH_MUST_STAY_DEFAULT"))
    types = {}
    for node_id, node_type in node_type_by_id.items():
        if NODE_KINDS.get(node_type) is not None:
            types[node_id] = node_type
            continue
        warnings.append(agent_messages.issue(node_id, "nodeType", "AGENT_NODE_TYPE_RETIRED",
                                             {"nodeId": node_id, "nodeType": node_type}))
        types[node_id] = "GENERATION"
    for node_id, config in node_patch_configs.items():
        collect(node_id, "config", lambda: _validate_node_config(node_id, config))
    for node_id, config in node_patch_configs.items():
        _validate_step_settings(node_id, NODE_KINDS.get(types.get(node_id)), config, issues)

    try:
        edges = _parse_edges(edges_json)
    except _Failure as e:
        issues.append(_issue_of(None, "edges", e))
        return _result(issues, {}, warnings)

    collect(None, "entryPoint", lambda: _require(
        entry_point in node_id_set, "AGENT_ENTRY_POINT_UNKNOWN", entryPoint=entry_point))
    collect(None, "edges", lambda: _validate_edges(edges, node_id_set))

    def conditional_edges():
        raw = edges.get("conditional_edges")
        if raw is None:
            return
        for el in _json_array(raw):
            source = _content_or_null(el.get("from")) if isinstance(el, dict) else None
            source = source if source in node_id_set else None
            collect(source, "edges", lambda: _validate_conditional_edge(_json_object(el), node_id_set, types, name_of))

    collect(None, "edges", conditional_edges)
    collect(None, "edges", lambda: _require(
        not _has_cycle(_adjacency(edges, include_tool_routes=False)), "AGENT_GRAPH_HAS_CYCLE"))
    configs = {**node_configs, **node_patch_configs}
    branch_edges = _validate_flow_steps(node_ids, types, entry_point, edges, configs, issues)
    _validate_route_steps(node_ids, types, edges, configs, name_of, issues)
    _validate_coding_steps(node_ids, types, configs, issues)
    _validate_approval_steps(node_ids, types, edges, configs, name_of, issues)
    _validate_ask_before(node_ids, types, configs, name_of, issues)
    collect(None, "edges", lambda: _validate_reachability(entry_point, node_id_set, edges, branch_edges))
    if tool_names is not None:
        _validate_tools(node_ids, types, configs, tool_names, node_patch_configs.keys(), stored_configs, issues, warnings)

    if any(i["field"] in ("edges", "entryPoint", "nodeType") for i in issues) or not all(n in configs for n in node_ids):
        return _result(issues, {}, warnings)
    parsed = {}
    for node_id, raw in configs.items():
        obj = _parse_object(raw)
        if obj is not None:
            parsed[node_id] = obj
    flow_issues, readable_keys = _analyze(node_ids, types, entry_point, edges, parsed, request_variables, name_of)
    return _result(issues + flow_issues, readable_keys, warnings + _judge_warnings(node_ids, types, parsed))


# ── Rules ────────────────────────────────────────────────────────────────────

def _vendor_of(raw: Optional[str]) -> Optional[str]:
    if raw is None:
        return None
    raw = _trim(raw)
    if not raw or "{" in raw:
        return None
    return LEGACY_VENDORS.get(raw.upper()) or raw.lower()


def _vendor_label(vendor: str) -> str:
    return VENDOR_LABELS.get(vendor) or _first_upper(vendor)


def _judge_warnings(node_ids, types, configs: dict) -> list:
    """A step that reads the results of a For each over vendors, on one of those vendors:
    it judges answers its own vendor wrote."""
    warnings = []
    for fid in [n for n in node_ids if types.get(n) == "FOR_EACH"]:
        config = configs.get(fid)
        if config is None:
            continue
        items = config.get("items")
        vendors = list(dict.fromkeys(
            v for v in (_vendor_of(_content_or_null(i.get("vendor")) if isinstance(i, dict) else None)
                        for i in (items if isinstance(items, list) else [])) if v is not None))
        if len(vendors) < 2:
            continue
        steps = config.get("steps")
        inner = {c for c in (_content_or_null(s) for s in (steps if isinstance(steps, list) else [])) if c is not None}
        keys = [k for k in (_content_or_null(config.get("saves")), _content_or_null(config.get("blind"))) if k is not None]
        for node_id in node_ids:
            if node_id == fid or node_id in inner or NODE_KINDS.get(types.get(node_id)) != "llm":
                continue
            step = configs.get(node_id)
            if step is None:
                continue
            template = _content_or_null(step.get("input_template")) or ""
            reads = any(re.search(r"\{" + re.escape(k) + r"[.}]", template) for k in keys)
            vendor = _vendor_of(_content_or_null(step.get("vendor")))
            if reads and vendor is not None and vendor in vendors:
                warnings.append(agent_messages.issue(node_id, "vendor", "AGENT_STEP_JUDGES_OWN_VENDOR", {
                    "stepId": node_id,
                    "vendors": " and ".join(_vendor_label(v) for v in vendors),
                    "vendor": _vendor_label(vendor),
                }))
    return warnings


def _validate_tools(node_ids, types, configs, known, changed, stored_configs, issues, warnings):
    """Rule 21."""
    def tools_of(config: Optional[str]) -> list:
        tools = (_parse_object(config) or {}).get("tools")
        return [t for t in tools if isinstance(t, str)] if isinstance(tools, list) else []

    for node_id in node_ids:
        kind = NODE_KINDS.get(types.get(node_id))
        if kind not in ("llm", "tools"):
            continue
        listed_before = set(tools_of(stored_configs.get(node_id))) if stored_configs is not None else None
        for tool in [t for t in tools_of(configs.get(node_id)) if t not in known]:
            found = agent_messages.issue(node_id, "tools", "AGENT_STEP_TOOL_UNKNOWN", {"stepId": node_id, "tool": tool})
            if listed_before is not None and node_id in changed and tool not in listed_before:
                issues.append(found)
            else:
                warnings.append(found)


def _validate_name(name: Optional[str]):
    """Rule 10."""
    if name is not None:
        _require(not _blank(name), "AGENT_RENAME_BLANK")


def _validate_node_config(node_id: str, config: str):
    """Rule 9: the config is JSON; rule 13: its temperature, when set, is 0-2; rule 14: its output contract."""
    try:
        parsed = _parse(config)
    except _Failure:
        raise _Coded("AGENT_NODE_CONFIG_INVALID_JSON", nodeId=node_id) from None
    if not isinstance(parsed, dict):
        return
    temperature = parsed.get("temperature")
    if temperature is not None and temperature is not JNULL:
        number = _double_or_null(temperature)
        _require(number is not None and 0.0 <= number <= 2.0, "AGENT_NODE_TEMPERATURE_INVALID",
                 nodeId=node_id, value=_json_text(temperature))
    output = parsed.get("output")
    if output is not None and output is not JNULL:
        _validate_output_fields(node_id, output, "output")


def _validate_output_fields(node_id: str, value, at: str):
    if not isinstance(value, list) or not value:
        raise _Coded("AGENT_OUTPUT_FIELDS_EMPTY", nodeId=node_id, path=at)
    keys = set()
    for i, element in enumerate(value):
        where = f"{at}[{i}]"
        if not isinstance(element, dict):
            raise _Coded("AGENT_OUTPUT_FIELD_NOT_OBJECT", nodeId=node_id, path=where)

        def text(name: str) -> Optional[str]:
            raw = _text(element.get(name))
            return _trim(raw) if raw is not None else None

        key = text("key")
        if key is None or not _OUTPUT_KEY.fullmatch(key):
            raise _Coded("AGENT_OUTPUT_FIELD_KEY_INVALID", nodeId=node_id, path=where)
        _require(key not in keys, "AGENT_OUTPUT_FIELD_KEY_DUPLICATE", nodeId=node_id, path=at, key=key)
        keys.add(key)
        _require(bool(text("label")), "AGENT_OUTPUT_FIELD_LABEL_MISSING", nodeId=node_id, path=f"{at}.{key}")
        field_type = text("type")
        _require(field_type in OUTPUT_TYPES, "AGENT_OUTPUT_FIELD_TYPE_INVALID",
                 nodeId=node_id, path=f"{at}.{key}", type=field_type, allowed=", ".join(OUTPUT_TYPES))
        if field_type == "choice":
            choices = element.get("choices")
            _require(isinstance(choices, list) and bool(choices) and all(isinstance(c, str) for c in choices),
                     "AGENT_OUTPUT_FIELD_CHOICES_MISSING", nodeId=node_id, path=f"{at}.{key}")
        if field_type == "list":
            fields = element.get("fields")
            if fields is not None and fields is not JNULL:
                _validate_output_fields(node_id, fields, f"{at}.{key}.fields")


def _validate_step_settings(node_id: str, kind: Optional[str], config: str, issues: list):
    """Rule 26: each setting out of range is its own issue, on that setting."""
    settings = _parse_object(config)
    if settings is None:
        return

    def guard(setting: str, rule: Callable[[], None]):
        try:
            rule()
        except _Failure as e:
            issues.append(_issue_of(node_id, setting, e))

    def set_value(setting: str):
        value = settings.get(setting)
        return None if value is JNULL else value

    for setting, (low, high) in STEP_WHOLE_NUMBERS.get(kind, {}).items():
        value = set_value(setting)
        if value is None:
            continue
        n = _int_or_null(value)
        guard(setting, lambda: _require(n is not None and low <= n <= high, "AGENT_FLOW_SETTING_OUT_OF_RANGE",
                                        nodeId=node_id, setting=setting, min=low, max=high))
    for setting, (low, high) in STEP_NUMBERS.get(kind, {}).items():
        value = set_value(setting)
        if value is None:
            continue
        n = _double_or_null(value)
        guard(setting, lambda: _require(n is not None and low <= n <= high, "AGENT_STEP_SETTING_NUMBER_OUT_OF_RANGE",
                                        nodeId=node_id, setting=setting, min=_plain(low), max=_plain(high)))
    for setting in STEP_TEXTS.get(kind, ()):
        value = set_value(setting)
        if value is None:
            continue
        guard(setting, lambda: _require(isinstance(value, str), "AGENT_STEP_SETTING_TEXT_INVALID",
                                        nodeId=node_id, setting=setting))


def _validate_edges(edges: dict, node_id_set):
    """Rules 2-3: plain edges."""
    raw = edges.get("edges")
    if raw is None:
        return
    for el in _json_array(raw):
        edge = _json_object(el)
        source = edge.get("from")
        if source is None:
            raise _Coded("AGENT_EDGE_FROM_MISSING")
        source = _content(_json_primitive(source))
        target = edge.get("to")
        if target is None:
            raise _Coded("AGENT_EDGE_TO_MISSING")
        target = _content(_json_primitive(target))
        _require(source in node_id_set, "AGENT_EDGE_SOURCE_UNKNOWN", **{"from": source})
        _require(target in node_id_set or target == END, "AGENT_EDGE_TARGET_UNKNOWN", to=target)


def _validate_conditional_edge(cond: dict, node_id_set, types: dict, name_of):
    """Rules 4-5: a conditional edge's structure, type, targets and condition_key."""
    source = cond.get("from")
    if source is None:
        raise _Coded("AGENT_CONDITIONAL_EDGE_FROM_MISSING")
    source = _content(_json_primitive(source))
    _require(source in node_id_set, "AGENT_CONDITIONAL_EDGE_SOURCE_UNKNOWN", **{"from": source})
    raw_type = cond.get("condition_type")
    condition_type = _content_or_null(_json_primitive(raw_type)) if raw_type is not None else None
    condition_type = condition_type if condition_type is not None else "bool"
    _require(condition_type in CONDITION_TYPES, "AGENT_CONDITIONAL_EDGE_TYPE_INVALID",
             name=name_of(source), conditionType=condition_type, allowed=", ".join(CONDITION_TYPES))
    _require(condition_type != "rules" or types.get(source) == "ROUTE", "AGENT_RULES_EDGE_NOT_FROM_ROUTE",
             name=name_of(source))
    _require(condition_type != "approval" or types.get(source) == "APPROVAL", "AGENT_APPROVAL_EDGE_NOT_FROM_APPROVAL",
             name=name_of(source))
    if condition_type not in ("tool_route", "rules", "approval"):
        key = cond.get("condition_key")
        if key is None:
            raise _Coded("AGENT_CONDITIONAL_EDGE_KEY_MISSING")
        key = _content(_json_primitive(key))
        _require(not _blank(key), "AGENT_CONDITIONAL_EDGE_KEY_BLANK", **{"from": source})
    routes = cond.get("routes")
    if routes is None:
        raise _Coded("AGENT_CONDITIONAL_EDGE_ROUTES_MISSING", **{"from": source})
    routes = _json_object(routes)
    if condition_type in BOOLEAN_CONDITION_TYPES:
        _require(set(routes) == {"true", "false"}, "AGENT_CONDITIONAL_EDGE_ROUTES_NOT_BOOLEAN",
                 **{"from": source}, conditionType=condition_type)
    elif condition_type != "rules":
        _require(bool(routes), "AGENT_CONDITIONAL_EDGE_ROUTES_EMPTY", **{"from": source})
    for value in routes.values():
        target = _content(_json_primitive(value))
        _require(target in node_id_set or target == END, "AGENT_CONDITIONAL_EDGE_TARGET_UNKNOWN", target=target)


def _strings(element) -> Optional[list]:
    """A list's text entries, or None when it isn't a list (non-text entries dropped)."""
    if not isinstance(element, list):
        return None
    return [e for e in element if isinstance(e, str)]


def _validate_ask_before(node_ids, types, configs, name_of, issues):
    """Rule 25."""
    in_flow = set()
    for flow in node_ids:
        if types.get(flow) not in ("FOR_EACH", "LOOP", "PARALLEL"):
            continue
        c = _parse_object(configs.get(flow))
        in_flow.update(_strings(c.get("steps") if c is not None else None) or [])
        branches = c.get("branches") if c is not None else None
        for branch in (branches if isinstance(branches, list) else []):
            in_flow.update(_strings(branch) or [])
    for node_id in node_ids:
        if NODE_KINDS.get(types.get(node_id)) not in ("llm", "tools"):
            continue
        config = _parse_object(configs.get(node_id))
        if config is None:
            continue
        raw = config.get("ask_before")
        if raw is None:
            continue
        name = name_of(node_id)

        def guard(rule: Callable[[], None]):
            try:
                rule()
            except _Failure as e:
                issues.append(_issue_of(node_id, "config", e))

        flagged = _strings(raw)
        if flagged is None or len(flagged) != len(raw):
            guard(lambda: _require(False, "AGENT_ASK_BEFORE_INVALID", name=name))
            continue
        if not flagged:
            continue
        guard(lambda: _require(node_id not in in_flow, "AGENT_ASK_BEFORE_IN_FLOW_STEP", name=name))
        listed = _strings(config.get("tools"))
        for tool in flagged:
            def rule():
                _require(tool != "ask_user", "AGENT_ASK_BEFORE_NOT_ALLOWED", name=name, tool=tool)
                _require(listed is None or tool in listed, "AGENT_ASK_BEFORE_NOT_LISTED", name=name, tool=tool)
            guard(rule)


def _objects(element) -> list:
    """`(element as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }`."""
    return [e for e in element if isinstance(e, dict)] if isinstance(element, list) else []


def _validate_approval_steps(node_ids, types, edges, configs, name_of, issues):
    """Rule 24."""
    approvals = [n for n in node_ids if types.get(n) == "APPROVAL"]
    if not approvals:
        return
    plain = _objects(edges.get("edges"))
    conditional = _objects(edges.get("conditional_edges"))

    def source_of(edge: dict) -> Optional[str]:
        return _content_or_null(edge.get("from"))

    into: dict = {}
    for src, targets in _adjacency(edges, include_tool_routes=True).items():
        for target in targets:
            into.setdefault(target, {})[src] = None
    for edge in conditional:
        if _content_or_null(edge.get("condition_type")) != "approval":
            continue
        src = source_of(edge)
        if src is None:
            continue
        routes = edge.get("routes")
        back = _content_or_null(routes.get(CHANGES)) if isinstance(routes, dict) else None
        if back is not None and back in into:
            into[back].pop(src, None)

    def before(node_id: Optional[str]) -> set:
        seen = set()
        stack = list(into.get(node_id, {}))
        while stack:
            nxt = stack.pop()
            if nxt != node_id and nxt not in seen:
                seen.add(nxt)
                stack.extend(into.get(nxt, {}))
        return seen

    def kind(node_id: Optional[str]) -> Optional[str]:
        return NODE_KINDS.get(types.get(node_id))

    for aid in approvals:
        name = name_of(aid)

        def guard(field: str, rule: Callable[[], None]):
            try:
                rule()
            except _Failure as e:
                issues.append(_issue_of(aid, field, e))

        config = _parse_object(configs.get(aid))

        def text(key: str) -> Optional[str]:
            value = _text(config.get(key)) if config is not None else None
            return None if _blank(value) else value

        earlier = before(aid)
        show = text("show")
        send_back = text("send_back")

        def shows():
            _require(show is not None, "AGENT_APPROVAL_SHOW_MISSING", name=name)
            _require(show in earlier, "AGENT_APPROVAL_SHOW_NOT_EARLIER", name=name)
            _require(kind(show) in ("llm", CODING_KIND), "AGENT_APPROVAL_SHOW_NO_RESPONSE", name=name)

        guard("config", shows)
        if send_back is not None and show is not None:
            guard("config", lambda: _require(
                send_back in earlier and kind(send_back) == "llm" and (send_back == show or send_back in before(show)),
                "AGENT_APPROVAL_SEND_BACK_INVALID", name=name))
        rounds = config.get("max_rounds") if config is not None else None
        if rounds is not None:
            n = _int_or_null(rounds)
            guard("config", lambda: _require(
                n is not None and APPROVAL_ROUNDS[0] <= n <= APPROVAL_ROUNDS[1], "AGENT_APPROVAL_ROUNDS_INVALID", name=name))

        own = [e for e in conditional if source_of(e) == aid]
        routes = None
        if len(own) == 1 and _content_or_null(own[0].get("condition_type")) == "approval":
            routes = own[0].get("routes")
            routes = routes if isinstance(routes, dict) else None
        if (any(source_of(e) == aid for e in plain) or routes is None
                or not {APPROVED, NOT_APPROVED} <= set(routes) or not set(routes) <= {APPROVED, NOT_APPROVED, CHANGES}):
            issues.append(agent_messages.issue(aid, "edges", "AGENT_APPROVAL_EDGES_INVALID", {"name": name}))
            continue
        changes_to = _content_or_null(routes.get(CHANGES))
        if changes_to != send_back:
            issues.append(agent_messages.issue(aid, "edges", "AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH", {"name": name}))


def _validate_coding_steps(node_ids, types, configs, issues):
    """Rule 23."""
    for node_id in [n for n in node_ids if NODE_KINDS.get(types.get(n)) == CODING_KIND]:
        def guard(field: str, rule: Callable[[], None]):
            try:
                rule()
            except _Failure as e:
                issues.append(_issue_of(node_id, field, e))

        config = _parse_object(configs.get(node_id))
        config = config if config is not None else {}
        agent = _text(config.get("agent"))
        guard("agent", lambda: _require(agent in CODING_AGENTS, "CODING_AGENT_UNKNOWN_AGENT",
                                        nodeId=node_id, agent=agent if agent is not None else ""))
        guard("workspace", lambda: _require(not _blank(_text(config.get("workspace"))), "CODING_AGENT_NO_WORKSPACE",
                                            nodeId=node_id))
        level = config.get("max_level")
        if level is not None and level is not JNULL:
            code = _text(level)
            guard("max_level", lambda: _require(code in CODING_LEVELS, "CODING_AGENT_MAX_LEVEL_INVALID", nodeId=node_id,
                                                level=code if code is not None else _json_text(level)))
        limit = config.get("time_limit_minutes")
        if limit is not None and limit is not JNULL:
            minutes = _int_or_null(limit)
            low, high = CODING_TIME_LIMIT_MINUTES
            guard("time_limit_minutes", lambda: _require(
                minutes is not None and low <= minutes <= high, "AGENT_FLOW_SETTING_OUT_OF_RANGE",
                nodeId=node_id, setting="time_limit_minutes", min=low, max=high))


def _validate_route_steps(node_ids, types, edges, configs, name_of, issues):
    """Rule 22."""
    plain = _objects(edges.get("edges"))
    conditional = _objects(edges.get("conditional_edges"))

    def source_of(edge: dict) -> Optional[str]:
        return _content_or_null(edge.get("from"))

    def type_of(edge: dict) -> str:
        t = _content_or_null(edge.get("condition_type"))
        return t if t is not None else "bool"

    for rid in [n for n in node_ids if types.get(n) == "ROUTE"]:
        name = name_of(rid)

        def guard(field: str, rule: Callable[[], None]):
            try:
                rule()
            except _Failure as e:
                issues.append(_issue_of(rid, field, e))

        config = _parse_object(configs.get(rid))
        paths = config.get("paths") if config is not None else None
        paths = paths if isinstance(paths, list) else None
        guard("config", lambda: _require(bool(paths), "AGENT_ROUTE_PATHS_MISSING", name=name))
        ids: dict = {}
        for i, el in enumerate(paths or []):
            def rule():
                if not isinstance(el, dict):
                    raise _Coded("AGENT_ROUTE_PATH_ID_MISSING", name=name, index=i + 1)
                path_id = _text(el.get("id"))
                if _blank(path_id):
                    raise _Coded("AGENT_ROUTE_PATH_ID_MISSING", name=name, index=i + 1)
                _require(path_id != OTHERWISE, "AGENT_ROUTE_PATH_ID_RESERVED", name=name, index=i + 1)
                _require(path_id not in ids, "AGENT_ROUTE_PATH_ID_DUPLICATE", name=name, path=path_id)
                ids[path_id] = None
                at = {"name": name, "path": path_id}
                _require(not _blank(_text(el.get("key"))), "AGENT_ROUTE_PATH_KEY_MISSING", **at)
                op = _text(el.get("op")) or ""
                _require(op in ROUTE_OPS, "AGENT_ROUTE_PATH_OP_INVALID", **at, op=op, allowed=", ".join(ROUTE_OPS))
                if op in ROUTE_OPS_WITHOUT_VALUE:
                    return
                raw = el.get("value")
                value = _content(raw) if _is_primitive(raw) and raw is not JNULL else None
                if _blank(value):
                    raise _Coded("AGENT_ROUTE_PATH_VALUE_MISSING", **at)
                number = _to_double_or_null(_trim(value))
                _require(op not in ROUTE_NUMBER_OPS or (number is not None and math.isfinite(number)),
                         "AGENT_ROUTE_PATH_VALUE_NOT_NUMBER", **at, value=value)
            guard("config", rule)

        own = [e for e in conditional if source_of(e) == rid]
        if any(source_of(e) == rid for e in plain) or len(own) > 1 or any(type_of(e) != "rules" for e in own):
            issues.append(agent_messages.issue(rid, "edges", "AGENT_ROUTE_EDGES_INVALID", {"name": name}))
            continue
        routes = own[0].get("routes") if len(own) == 1 else None
        routes = routes if isinstance(routes, dict) else None
        if routes is None or OTHERWISE not in routes:
            issues.append(agent_messages.issue(rid, "edges", "AGENT_ROUTE_OTHERWISE_MISSING", {"name": name}))
        if not paths:
            continue
        labels = [k for k in (routes or {}) if k != OTHERWISE]
        for label in labels:
            if label not in ids:
                issues.append(agent_messages.issue(rid, "edges", "AGENT_ROUTE_PATH_UNKNOWN", {"name": name, "path": label}))
        for path_id in ids:
            if path_id not in labels:
                issues.append(agent_messages.issue(rid, "edges", "AGENT_ROUTE_PATH_UNCONNECTED",
                                                   {"name": name, "path": path_id}))


def _adjacency(edges: dict, include_tool_routes: bool = True) -> dict:
    """Plain + conditional edges, "__end__" left out. Without the tool routes, tool_route
    edges and Approval steps' "changes" routes are skipped (for the cycle rule only)."""
    adjacency: dict = {}
    raw = edges.get("edges")
    if raw is not None:
        for el in _json_array(raw):
            edge = _json_object(el)
            if edge.get("from") is None:
                continue
            source = _content(_json_primitive(edge["from"]))
            if edge.get("to") is None:
                continue
            target = _content(_json_primitive(edge["to"]))
            if target != END:
                adjacency.setdefault(source, {})[target] = None
    raw = edges.get("conditional_edges")
    if raw is not None:
        for el in _json_array(raw):
            cond = _json_object(el)
            condition_type = _content(_json_primitive(cond["condition_type"])) if cond.get("condition_type") is not None \
                else "bool"
            if not include_tool_routes and condition_type == "tool_route":
                continue
            if cond.get("from") is None:
                continue
            source = _content(_json_primitive(cond["from"]))
            routes = cond.get("routes")
            if routes is None:
                continue
            for label, value in _json_object(routes).items():
                if not include_tool_routes and condition_type == "approval" and label == CHANGES:
                    continue
                target = _content(_json_primitive(value))
                if target != END:
                    adjacency.setdefault(source, {})[target] = None
    return adjacency


def _has_cycle(adjacency: dict) -> bool:
    """Rule 6: an iterative three-colour DFS."""
    visited, in_stack = set(), set()

    def dfs(start: str) -> bool:
        stack = [(start, iter(adjacency.get(start, {})))]
        visited.add(start)
        in_stack.add(start)
        while stack:
            node, neighbours = stack[-1]
            nxt = next(neighbours, None)
            if nxt is None:
                stack.pop()
                in_stack.discard(node)
                continue
            if nxt in in_stack:
                return True
            if nxt not in visited:
                visited.add(nxt)
                in_stack.add(nxt)
                stack.append((nxt, iter(adjacency.get(nxt, {}))))
        return False

    return any(n not in visited and dfs(n) for n in list(adjacency))


def _validate_reachability(entry_point: str, node_id_set, edges: dict, implied: dict):
    """Rule 7: every node is reachable from the entry point, a flow step's implied edges included."""
    adjacency = {k: dict(v) for k, v in _adjacency(edges).items()}
    for source, targets in implied.items():
        adjacency.setdefault(source, {}).update(dict.fromkeys(targets))
    visited = set()
    queue = [entry_point]
    while queue:
        current = queue.pop(0)
        if current in visited:
            continue
        visited.add(current)
        queue.extend(n for n in adjacency.get(current, {}) if n not in visited)
    unreachable = [n for n in node_id_set if n not in visited]
    if unreachable:
        raise _Coded("AGENT_NODES_UNREACHABLE", entryPoint=entry_point, nodeIds=", ".join(unreachable))


def _validate_flow_steps(node_ids, types, entry_point, edges, configs, issues) -> dict:
    """Rules 15-17; returns each flow step's implied edges (to each branch's first step, then along it)."""
    def guard(flow_id: str, block: Callable[[], None]):
        try:
            block()
        except _Failure as e:
            found = _step_id_in(e.message)
            issues.append(_issue_of(found if found is not None else flow_id, "config", e))

    def config_of(node_id: str) -> Optional[dict]:
        return _parse_object(configs.get(node_id))

    def strings(element) -> Optional[list]:
        return [e if isinstance(e, str) else None for e in element] if isinstance(element, list) else None

    with_edges = set()
    for key in ("edges", "conditional_edges"):
        raw = edges.get(key)
        if raw is None:
            continue
        for el in _json_array(raw):
            source = _json_object(el).get("from")
            if source is not None:
                with_edges.add(_content(_json_primitive(source)))
    targeted = {t for targets in _adjacency(edges).values() for t in targets}
    implied: dict = {}
    owner: dict = {}

    def check_step(node_id: str, flow_id: str, branch: Optional[int]):
        at = {"nodeId": flow_id, "stepId": node_id}
        if branch is not None:
            at["branch"] = branch

        def pick(inside: str, in_branch: str) -> str:
            return inside if branch is None else in_branch

        _require(node_id in node_ids, pick("AGENT_INNER_STEP_UNKNOWN", "AGENT_BRANCH_STEP_UNKNOWN"), **at)
        _require(node_id != flow_id and node_id != entry_point,
                 pick("AGENT_INNER_STEP_NOT_ALLOWED", "AGENT_BRANCH_STEP_NOT_ALLOWED"), **at)
        previous = owner.get(node_id)
        owner[node_id] = flow_id
        if previous is not None:
            if previous == flow_id or (types.get(previous) == types.get(flow_id) and types.get(flow_id) == "PARALLEL"):
                raise _Coded("AGENT_STEP_IN_TWO_BRANCHES", stepId=node_id)
            raise _Coded("AGENT_STEP_IN_TWO_FLOWS", stepId=node_id, first=previous, second=flow_id)
        kind = NODE_KINDS.get(types.get(node_id))
        _require(kind != CODING_KIND, "CODING_AGENT_IN_FLOW_STEP", **at)
        _require(types.get(node_id) != "APPROVAL", "AGENT_APPROVAL_IN_FLOW_STEP", **at)
        _require(kind in ("llm", "memory"), pick("AGENT_INNER_STEP_TYPE_INVALID", "AGENT_BRANCH_STEP_TYPE_INVALID"),
                 **at, nodeType=types.get(node_id))
        _require(node_id not in with_edges and node_id not in targeted,
                 {"FOR_EACH": "AGENT_FOR_EACH_STEP_HAS_EDGES", "LOOP": "AGENT_LOOP_STEP_HAS_EDGES"}.get(
                     types.get(flow_id), "AGENT_BRANCH_STEP_HAS_EDGES"), **at)
        step_config = config_of(node_id)
        _require(types.get(flow_id) == "LOOP" or not writes_answer(types.get(node_id), step_config),
                 pick("AGENT_INNER_STEP_WRITES_ANSWER", "AGENT_BRANCH_STEP_WRITES_ANSWER"), **at)
        tools = strings(step_config.get("tools") if step_config is not None else None) or []
        _require(branch is None or not tools, "AGENT_BRANCH_STEP_CALLS_TOOLS", **at)
        _require("spawn_agent" not in tools, "AGENT_INNER_STEP_USES_HELPERS", **at)
        _require("ask_user" not in tools, "AGENT_INNER_STEP_ASKS_PERSON", **at)

    def chain(flow_id: str, steps: list):
        implied.setdefault(flow_id, []).append(steps[0])
        for a, b in zip(steps, steps[1:]):
            implied.setdefault(a, []).append(b)

    def int_in(element, low: int, high: int, default: int, node_id: str, setting: str) -> int:
        if element is None or element is JNULL:
            return default
        value = _int_or_null(element)
        if value is None or not low <= value <= high:
            raise _Coded("AGENT_FLOW_SETTING_OUT_OF_RANGE", nodeId=node_id, setting=setting, min=low, max=high)
        return value

    def missing(element) -> bool:
        return element is None or element is JNULL

    def for_each(fid: str):
        config = config_of(fid)
        steps = strings(config.get("steps")) if config is not None else None
        if config is None or not steps or any(_blank(s) for s in steps):
            raise _Coded("AGENT_FOR_EACH_STEPS_MISSING", nodeId=fid)
        items = None if missing(config.get("items")) else config.get("items")
        items_from = None if missing(config.get("itemsFrom")) else config.get("itemsFrom")
        _require((items is None) != (items_from is None), "AGENT_FOR_EACH_ITEMS_SOURCE", nodeId=fid)
        _require(items is None or isinstance(items, list), "AGENT_FOR_EACH_ITEMS_NOT_LIST", nodeId=fid)
        _require(items_from is None or not _blank(_text(items_from)), "AGENT_FOR_EACH_ITEMS_FROM_INVALID", nodeId=fid)
        saves = _text(config.get("saves"))
        _require(saves is not None and bool(_OUTPUT_KEY.fullmatch(saves)) and saves != ANSWER,
                 "AGENT_FOR_EACH_SAVES_INVALID", nodeId=fid)
        int_in(config.get("maxParallel"), 1, 10, 5, fid, "maxParallel")
        max_items = int_in(config.get("maxItems"), 1, 100, 20, fid, "maxItems")
        item_count = len(items) if isinstance(items, list) else 0
        _require(item_count <= max_items, "AGENT_FOR_EACH_TOO_MANY_ITEMS", nodeId=fid, count=item_count, max=max_items)
        blind = config.get("blind")
        if not missing(blind):
            key = _text(blind)
            _require(key is not None and bool(_OUTPUT_KEY.fullmatch(key)) and key != ANSWER and key != saves,
                     "AGENT_FOR_EACH_BLIND_INVALID", nodeId=fid)
        keyed = config.get("minKeyedVendors")
        if not missing(keyed):
            vendors = sum(1 for i in items if isinstance(i, dict) and i.get("vendor") is not None) \
                if isinstance(items, list) else 0
            _require(vendors > 0, "AGENT_FOR_EACH_KEYED_VENDORS_NEED_ITEMS", nodeId=fid)
            int_in(keyed, 1, 10, 1, fid, "minKeyedVendors")
        label = config.get("label")
        if not missing(label):
            _require(isinstance(label, str), "AGENT_STEP_SETTING_TEXT_INVALID", nodeId=fid, setting="label")
        for step in steps:
            check_step(step, fid, None)
        chain(fid, steps)

    def loop(lid: str):
        config = config_of(lid)
        steps = strings(config.get("steps")) if config is not None else None
        if config is None or not steps or any(_blank(s) for s in steps):
            raise _Coded("AGENT_LOOP_STEPS_MISSING", nodeId=lid)
        exit_route = config.get("exit")
        if not isinstance(exit_route, dict):
            raise _Coded("AGENT_LOOP_EXIT_MISSING", nodeId=lid)
        _require(not _blank(_text(exit_route.get("key"))), "AGENT_LOOP_EXIT_KEY_MISSING", nodeId=lid)
        exit_type = _text(exit_route.get("type"))
        exit_type = exit_type if exit_type is not None else "value"
        _require(exit_type in ("value", "bool", "list_empty"), "AGENT_LOOP_EXIT_TYPE_INVALID", nodeId=lid, type=exit_type)
        value = exit_route.get("value")
        _require(exit_type != "value" or isinstance(value, str)
                 or (isinstance(value, list) and bool(value) and all(isinstance(v, str) for v in value)),
                 "AGENT_LOOP_EXIT_VALUE_MISSING", nodeId=lid)
        _require(not missing(config.get("maxPasses")), "AGENT_LOOP_MAX_PASSES_MISSING", nodeId=lid)
        int_in(config.get("maxPasses"), 1, 10, 1, lid, "maxPasses")
        for step in steps:
            check_step(step, lid, None)
        chain(lid, steps)

    def parallel(pid: str):
        config = config_of(pid)
        raw = config.get("branches") if config is not None else None
        branches = [strings(b) for b in raw] if isinstance(raw, list) else None
        if config is None or branches is None or len(branches) < 2 or any(
                not b or any(s is None for s in b) for b in branches):
            raise _Coded("AGENT_PARALLEL_BRANCHES_INVALID", nodeId=pid)
        join = strings(config.get("join"))
        if not join or any(_blank(k) for k in join):
            raise _Coded("AGENT_PARALLEL_JOIN_MISSING", nodeId=pid)
        for i, branch in enumerate(branches):
            for step in branch:
                check_step(step, pid, i + 1)
            chain(pid, branch)

    for flow_type, block in (("FOR_EACH", for_each), ("LOOP", loop), ("PARALLEL", parallel)):
        for flow_id in [n for n in node_ids if types.get(n) == flow_type]:
            guard(flow_id, lambda: block(flow_id))
    return implied


def _parse_edges(edges_json: str) -> dict:
    try:
        return _json_object(_parse(edges_json))
    except _Failure:
        raise _Coded("AGENT_EDGES_INVALID_JSON") from None


# ── What each step may read (GraphDataFlow) ──────────────────────────────────

class _Written:
    __slots__ = ("key", "label", "source_step_id", "source_type", "fields")

    def __init__(self, key, label, source_step_id, source_type, fields=()):
        self.key = key
        self.label = label
        self.source_step_id = source_step_id
        self.source_type = source_type
        self.fields = list(fields)


def _analyze(node_ids, types, entry_point, edges, configs, request_variables, name_of):
    """Rules 18-20 and readableKeys: the keys written before each step on every path (a
    must-analysis over the edges, through Parallel, For each and Loop steps)."""
    issues = []

    def issue(step_id, at, code, /, **values):
        issues.append(agent_messages.issue(step_id, at, code, {"stepId": step_id, **values}))

    def cfg(node_id) -> dict:
        c = configs.get(node_id)
        return c if c is not None else {}

    def str_of(o: dict, k: str) -> Optional[str]:
        return _text(o.get(k))

    def strings(element) -> list:
        if not isinstance(element, list):
            return []
        return [c for c in (_content_or_null(e) for e in element) if c is not None]

    def kind(node_id):
        return NODE_KINDS.get(types.get(node_id))

    branches_of = {}
    for pid in [n for n in node_ids if types.get(n) == "PARALLEL"]:
        raw = cfg(pid).get("branches")
        branches_of[pid] = [strings(b) for b in raw] if isinstance(raw, list) else []
    inner_of = {n: strings(cfg(n).get("steps")) for n in node_ids if types.get(n) in ("FOR_EACH", "LOOP")}
    owner_of = {}
    for pid, branches in branches_of.items():
        for step in (s for b in branches for s in b):
            owner_of[step] = pid
    for fid, steps in inner_of.items():
        for step in steps:
            owner_of[step] = fid
    top_level = [n for n in node_ids if n not in owner_of]

    def written(key, node_id, node_type):
        return _Written(key, WRITTEN_LABELS.get(key) or _humanize(key), node_id, node_type)

    def step_writes(node_id) -> list:
        c = cfg(node_id)
        node_type = types.get(node_id) or ""
        k = kind(node_id)
        if k == "llm":
            fields = [f for f in c["output"] if isinstance(f, dict)] if isinstance(c.get("output"), list) else None
            if fields:
                out = []
                for f in fields:
                    key = str_of(f, "key")
                    if key is None:
                        continue
                    nested = f.get("fields")
                    sub = [s for s in ((str_of(n, "key") if isinstance(n, dict) else None)
                                       for n in (nested if isinstance(nested, list) else [])) if s is not None]
                    label = str_of(f, "label")
                    out.append(_Written(key, label if label is not None else key, node_id, node_type, sub))
                return out
            key = output_key_of(node_type, c)
            return [written(key, node_id, node_type)] if key is not None else []
        if k == "memory":
            return [_Written("memories", "Memories", node_id, node_type),
                    _Written("memories_block", "Memories", node_id, node_type)]
        if k == "human_input":
            key = str_of(c, "output_key")
            return [written(key if key is not None else "human_response", node_id, node_type)]
        if k == "coding":
            key = output_key_of(node_type, c)
            return [written(key, node_id, node_type)] if key is not None else []
        if k == "approval":
            return [_Written("approved", WRITTEN_LABELS["approved"], node_id, node_type),
                    _Written("approval", WRITTEN_LABELS["approval"], node_id, node_type, ["decision", "note", "round"])]
        return []

    def keys_of(writes) -> list:
        return [w.key for w in writes]

    def node_writes(node_id) -> list:
        node_type = types.get(node_id)
        if node_type == "PARALLEL":
            return [w for b in branches_of.get(node_id, []) for s in b for w in step_writes(s)]
        if node_type == "FOR_EACH":
            saves = str_of(cfg(node_id), "saves")
            saves = saves if saves is not None else node_id
            steps = inner_of.get(node_id, [])
            result_fields = keys_of(step_writes(steps[-1])) if steps else []
            out = [_Written(saves, _humanize(saves), node_id, "FOR_EACH",
                            ["item", "result", "error"] + [f"result.{f}" for f in result_fields])]
            blind = str_of(cfg(node_id), "blind")
            if blind is not None:
                out.append(_Written(blind, _humanize(blind), node_id, "FOR_EACH",
                                    ["label", "result"] + [f"result.{f}" for f in result_fields]))
                out.append(_Written(f"{blind}_key", _humanize(f"{blind}_key"), node_id, "FOR_EACH"))
            return out
        if node_type == "LOOP":
            return [w for s in inner_of.get(node_id, []) for w in step_writes(s)] + [
                _Written("loop_capped", WRITTEN_LABELS["loop_capped"], node_id, "LOOP")]
        return step_writes(node_id)

    writes_of = {n: node_writes(n) for n in top_level}
    written_anywhere = {w.key for n in node_ids for w in step_writes(n)} | {w.key for ws in writes_of.values() for w in ws}

    preds: dict = {}
    to_end = {}
    raw = edges.get("edges")
    if raw is not None:
        for el in _json_array(raw):
            e = _json_object(el)
            if e.get("from") is None:
                continue
            source = _content(_json_primitive(e["from"]))
            if e.get("to") is None:
                continue
            target = _content(_json_primitive(e["to"]))
            if target == END:
                to_end[source] = None
            else:
                preds.setdefault(target, {})[source] = None
    raw = edges.get("conditional_edges")
    if raw is not None:
        for el in _json_array(raw):
            c = _json_object(el)
            if c.get("from") is None:
                continue
            source = _content(_json_primitive(c["from"]))
            routes = c.get("routes")
            if routes is None:
                continue
            for route in _json_object(routes).values():
                target = _content(_json_primitive(route))
                if target == END:
                    to_end[source] = None
                else:
                    preds.setdefault(target, {})[source] = None

    universe = frozenset(written_anywhere | BUILTINS)
    in_keys = {n: (BUILTINS if n == entry_point else universe) for n in top_level}
    out_keys = {n: universe for n in top_level}
    changed = True
    while changed:
        changed = False
        for node_id in top_level:
            if node_id == entry_point:
                incoming = BUILTINS
            else:
                sets = [out_keys[p] for p in preds.get(node_id, {}) if p in out_keys]
                incoming = frozenset.intersection(*sets) if sets else frozenset()
            out = incoming | frozenset(keys_of(writes_of[node_id]))
            if incoming != in_keys[node_id] or out != out_keys[node_id]:
                in_keys[node_id] = incoming
                out_keys[node_id] = out
                changed = True

    source_of: dict = {}
    for w in (w for ws in writes_of.values() for w in ws):
        source_of.setdefault(w.key, w)
    for w in (w for n in node_ids for w in step_writes(n)):
        source_of.setdefault(w.key, w)

    readable: dict = {}
    item_fields: dict = {}
    for node_id in top_level:
        readable[node_id] = in_keys[node_id]
    for pid, branches in branches_of.items():
        for branch in branches:
            seen = in_keys.get(pid, frozenset())
            for step in branch:
                readable[step] = seen
                seen = seen | frozenset(keys_of(step_writes(step)))
    for fid, steps in inner_of.items():
        seen = in_keys.get(fid, frozenset())
        if types.get(fid) == "FOR_EACH":
            seen = seen | {"item"}
            c = cfg(fid)
            items = c.get("items")
            fixed = list(dict.fromkeys(k for i in items if isinstance(i, dict) for k in i)) \
                if isinstance(items, list) else None
            items_from = str_of(c, "itemsFrom")
            source = source_of.get(items_from) if items_from is not None else None
            item_fields[fid] = fixed if fixed is not None else (list(source.fields) if source is not None else [])
        for step in steps:
            readable[step] = seen
            seen = seen | frozenset(keys_of(step_writes(step)))

    def check_read(step_id, field, key, optional, in_for_each):
        head = key.split(".", 1)[0]
        if head == "item":
            if not in_for_each:
                issue(step_id, field, "AGENT_STEP_READS_ITEM_OUTSIDE_FOR_EACH", placeholder="{" + key + "}")
            return
        if head in BUILTINS:
            return
        can_read = readable.get(step_id, frozenset())
        if head in can_read or (head in written_anywhere and optional):
            return
        if head in written_anywhere:
            issue(step_id, field, "AGENT_STEP_READS_BEFORE_WRITTEN", key=head)
        elif not request_variables:
            issue(step_id, field, "AGENT_STEP_READS_UNWRITTEN", key=head)

    def check_template(step_id, field, template, in_for_each):
        plain = _REQUEST_VARIABLE.sub("", template)
        optional: dict = {}

        def lift(m):
            optional[m.group(1)] = None
            for p in _PLACEHOLDER.finditer(m.group(2)):
                optional[p.group(1)] = None
            return ""

        required = _SECTION.sub(lift, plain)
        for p in _PLACEHOLDER.finditer(required):
            check_read(step_id, field, p.group(1), False, in_for_each)
        for key in optional:
            check_read(step_id, field, key, True, in_for_each)

    def item_outside(step_id, in_for_each):
        if in_for_each:
            return
        own_item = ("label",) if types.get(step_id) == "FOR_EACH" else ()
        for field, value in cfg(step_id).items():
            if field != "input_template" and field not in own_item and isinstance(value, str) and any(
                    p.group(1).split(".", 1)[0] == "item" for p in _PLACEHOLDER.finditer(value)):
                issue(step_id, field, "AGENT_STEP_USES_ITEM_OUTSIDE_FOR_EACH", field=field)

    for node_id in node_ids:
        if node_id not in readable:
            continue
        owner = owner_of.get(node_id)
        in_for_each = owner is not None and types.get(owner) == "FOR_EACH"
        c = cfg(node_id)
        template = str_of(c, "input_template")
        if template is not None:
            check_template(node_id, "input_template", template, in_for_each)
        if kind(node_id) == "human_input" and str_of(c, "prompt_template") is not None:
            check_template(node_id, "prompt_template", str_of(c, "prompt_template"), in_for_each)
        if kind(node_id) == "approval" and str_of(c, "question") is not None:
            check_template(node_id, "question", str_of(c, "question"), in_for_each)
        item_outside(node_id, in_for_each)
    for fid in [f for f in inner_of if types.get(f) == "FOR_EACH"]:
        items_from = str_of(cfg(fid), "itemsFrom")
        if items_from is not None:
            check_read(fid, "itemsFrom", items_from, False, False)
    for lid, steps in [(lid, s) for lid, s in inner_of.items() if types.get(lid) == "LOOP"]:
        exit_route = cfg(lid).get("exit")
        key = str_of(exit_route, "key") if isinstance(exit_route, dict) else None
        if key is None:
            continue
        after_pass = in_keys.get(lid, frozenset()) | {w.key for s in steps for w in step_writes(s)}
        if key not in after_pass and key not in BUILTINS and (key in written_anywhere or not request_variables):
            issue(lid, "exit", "AGENT_LOOP_EXIT_KEY_UNWRITTEN", key=key)
    raw = edges.get("conditional_edges")
    if raw is not None:
        for el in _json_array(raw):
            c = _json_object(el)
            if c.get("from") is None:
                continue
            source = _content(_json_primitive(c["from"]))
            key = _content_or_null(_json_primitive(c["condition_key"])) if c.get("condition_key") is not None else None
            if key is None:
                continue
            condition_type = _content_or_null(_json_primitive(c["condition_type"])) \
                if c.get("condition_type") is not None else None
            if condition_type in ("tool_route", "rules", "approval") or source not in out_keys:
                continue
            if key not in out_keys[source] and key not in BUILTINS:
                issue(source, "routes", "AGENT_STEP_ROUTES_BEFORE_WRITTEN" if key in written_anywhere
                      else "AGENT_STEP_ROUTES_ON_UNWRITTEN", key=key)
    for rid in [n for n in top_level if types.get(n) == "ROUTE"]:
        can_read = in_keys[rid]
        paths = cfg(rid).get("paths")
        heads = []
        for p in (paths if isinstance(paths, list) else []):
            key = str_of(p, "key") if isinstance(p, dict) else None
            head = _trim(key).split(".", 1)[0] if key is not None else ""
            if head:
                heads.append(head)
        for head in dict.fromkeys(heads):
            if head in can_read or head in BUILTINS:
                continue
            if head in written_anywhere:
                code = "AGENT_ROUTE_READS_BEFORE_WRITTEN"
            elif request_variables:
                continue
            else:
                code = "AGENT_ROUTE_READS_UNWRITTEN"
            issues.append(agent_messages.issue(rid, "config", code, {"name": name_of(rid), "key": head}))

    for node_id in _sorted(n for n in to_end if n in out_keys):
        if ANSWER not in out_keys[node_id]:
            issue(node_id, None, "AGENT_STEP_ENDS_WITHOUT_ANSWER")

    for pid, branches in branches_of.items():
        first_writer: dict = {}
        for i, branch in enumerate(branches):
            for key in dict.fromkeys(w.key for s in branch for w in step_writes(s)):
                earlier = first_writer.setdefault(key, i + 1)
                if earlier != i + 1:
                    issue(pid, "branches", "AGENT_BRANCHES_WRITE_SAME_KEY", first=earlier, second=i + 1, key=key)

    readable_keys = {}
    for node_id, keys in readable.items():
        entries = [_readable(key, label, None, "BUILTIN") for key, label in BUILTIN_LABELS.items()]
        owner = owner_of.get(node_id)
        if owner is not None and types.get(owner) == "FOR_EACH":
            entries.append(_readable("item", "Item", owner, "FOR_EACH", item_fields.get(owner, [])))
        for key in _sorted(k for k in keys if k not in BUILTINS and k != "memories_block" and k != "item"):
            w = source_of.get(key)
            if w is not None:
                entries.append(_readable(key, w.label, w.source_step_id, w.source_type, w.fields))
        readable_keys[node_id] = entries
    return issues, readable_keys


def _readable(key, label, source_step_id, source_type, fields=()) -> dict:
    """ReadableKey."""
    return {"key": key, "label": label, "sourceStepId": source_step_id, "sourceType": source_type, "fields": list(fields)}

