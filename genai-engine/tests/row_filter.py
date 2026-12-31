"""Milvus filter expressions over plain dict rows, for the tests' fake clients:
the operators the engine writes. A field the row doesn't have meets no
condition, not even a negated one, which is what Milvus does with a dynamic
field; an expression outside this grammar is an error. That it reads them as
Milvus does is held by tests/test_vector_store_contract.py."""
import re

# A string's own escapes come first, and only these are any; a `like` pattern's are in what is left.
_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", "a": "\a", "b": "\b", "f": "\f", "v": "\v"}
_TOKEN = re.compile(r'\s*("(?:[^"\\\r\n]|\\["\'?abfnrtv\\])*"|-?\d+|==|!=|<=|>=|<|>|[()\[\],]|[A-Za-z_]\w*)')
_COMPARE = {
    "==": lambda a, b: a == b, "!=": lambda a, b: a != b, "<": lambda a, b: a < b, "<=": lambda a, b: a <= b,
    ">": lambda a, b: a > b, ">=": lambda a, b: a >= b, "in": lambda a, b: a in b,
    "like": lambda a, b: re.fullmatch(_like(b), a, re.DOTALL) is not None,
}


def _tokens(text: str) -> list[str]:
    out, at = [], 0
    while text[at:].strip():
        found = _TOKEN.match(text, at)
        if found is None:
            raise AssertionError(f"not a filter this fake knows: {text}")
        out.append(found[1])
        at = found.end()
    return out


def _like(pattern: str) -> str:
    """The pattern as a regular expression. A backslash escapes a wildcard and is itself anywhere else; percent
    signs at the end are a wildcard, also behind a backslash."""
    text = pattern.rstrip("%")
    parts = [re.escape(p[1]) if len(p) == 2 else ".*" if p == "%" else "." if p == "_" else re.escape(p)
             for p in re.findall(r"\\[%_]|.", text, re.DOTALL)]
    return "".join(parts) + (".*" if text != pattern else "")


class _Filter:
    def __init__(self, text: str):
        self._text, self._left = text, _tokens(text)

    def _next(self, expected: str = None) -> str:
        token = self._left.pop(0) if self._left else ""
        if not token or (expected and token != expected):
            raise AssertionError(f"not a filter this fake knows: {self._text}")
        return token

    def _value(self):
        token = self._next()
        if token == "[":
            values = [self._value()]
            while (token := self._next()) == ",":
                values.append(self._value())
            if token != "]":
                raise AssertionError(f"not a filter this fake knows: {self._text}")
            return values
        if token.startswith('"'):
            return re.sub(r"\\(.)", lambda found: _ESCAPES.get(found[1], found[1]), token[1:-1])
        return int(token)

    def _term(self):
        if self._left[:1] == ["("]:
            self._next("(")
            inner = self.any_of()
            self._next(")")
            return inner
        field, operator = self._next(), self._next()
        if operator not in _COMPARE:
            raise AssertionError(f"not a filter this fake knows: {self._text}")
        value = self._value()
        return lambda row: row.get(field) is not None and _COMPARE[operator](row[field], value)

    def _all_of(self):
        terms = [self._term()]
        while self._left[:1] == ["and"]:
            self._next()
            terms.append(self._term())
        return lambda row: all(term(row) for term in terms)

    def any_of(self):
        groups = [self._all_of()]
        while self._left[:1] == ["or"]:
            self._next()
            groups.append(self._all_of())
        return lambda row: any(group(row) for group in groups)

    def whole(self):
        found = self.any_of()
        if self._left:
            raise AssertionError(f"not a filter this fake knows: {self._text}")
        return found


def matches(row: dict, expression: str) -> bool:
    return _Filter(expression).whole()(row)
