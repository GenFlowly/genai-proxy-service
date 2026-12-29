"""The keyword leg's words: one tokenizer for the query and for every text
index, so a term means the same thing in SQLite and in Postgres.

A token is a run of letters, digits and underscores of the composed (NFC)
text, lowercased. A vowel sign written on a letter belongs to the word;
Arabic and Hebrew vowel points, which most texts leave out, are left out here
too. Chinese, Japanese, Korean, Thai, Lao, Khmer and Burmese are written
without the spaces that would end a token, so a run of them is its
overlapping character pairs and its last character: a word inside a sentence
is found by the pairs it is made of, a single character as the start of a
pair. A query's terms are its
tokens of two characters or more (without a run's last character, unless the
run is that character), deduplicated, in the order written. A chunk holds a
term when one of its tokens equals it; the last term of a query being typed
may also match as a prefix.

A query is what a customer, or whoever wrote what they pasted, typed: every
step here takes time in proportion to its length, and what a search needs of
it is made once and not once a result.
"""
import functools
import re
import unicodedata
from typing import Iterable, Sequence

MIN_TERM_CHARS = 2
MAX_TERMS = 8
MAX_IDENTIFIER_WORDS = 8
MAX_IDENTIFIER_CHARS = 120
SNIPPET_CHARS = 160
MIN_IDENTIFIER_QUERY_CHARS = 3
# No text has more marks on one letter (Unicode's stream-safe format).
MAX_MARKS = 30
COMMON_WORDS = frozenset("""
    about above after again all also am an and any are as at be because been before being below between both but by can
    could did do does doing done down during each few for from further get give go going had has have having he her here
    hers him his how if in into is it its just know let like ll make many may me might more most much must my need no nor
    not now of off on once one only or other our out over own please re same say see she should show so some such tell
    than that the their them then there these they thing things this those through to too under until up us use used very
    want was we were what when where which while who whom why will with would yes you your yours
""".split())

_TOKEN = re.compile(r"\w+", re.UNICODE)
_UNSPACED = ("\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\ua9e0-\ua9ff\uaa60-\uaa7f"
             "\u3005-\u3007\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff66-\uff9f"
             "\U00020000-\U0003134f")
# Hebrew and Arabic points, the Arabic stretch mark, and the joiners that only shape letters.
_UNWRITTEN = re.compile("[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u0610-\u061a\u0640\u064b-\u065f\u0670"
                        "\u06d6-\u06dc\u06df-\u06e4\u06e7\u06e8\u06ea-\u06ed\u200c\u200d]")
# Marks that do not spell anything: variation selectors and the ones that decorate symbols.
_NOT_SPELLING = (range(0x20D0, 0x2100), range(0xFE00, 0xFE10))
_LAST_MARK = 0x1E94A
_SCRIPT_RUN = re.compile(f"([{_UNSPACED}]+)|[^{_UNSPACED}]+")
_QUOTE_OR_STAR = re.compile(r'["*]')
_IDENT = re.compile(r"[\w$][\w$./:-]*")
_EDGE_PUNCTUATION = "./:-"
_INNER_CAPITAL = re.compile(r"[a-z][A-Z]")
_DOTTED = re.compile(r"[A-Za-z]\.[A-Za-z]")
_DIGIT = re.compile(r"\d")
_LETTER = re.compile(r"[A-Za-z]")


def _composed(text: str) -> str:
    return text if text.isascii() else unicodedata.normalize("NFC", text)


@functools.cache
def _spelled() -> tuple[re.Pattern, re.Pattern]:
    """(a word, a letter), each with the marks written on it."""
    marks = "".join(chr(c) for c in range(0x300, _LAST_MARK + 1)
                    if unicodedata.category(chr(c)) in ("Mn", "Mc") and not any(c in r for r in _NOT_SPELLING))
    return re.compile(rf"\w[\w{marks}]*"), re.compile(rf".[{marks}]*", re.DOTALL)


@functools.cache
def _too_many_marks() -> re.Pattern:
    mark = "[" + "".join(chr(c) for c in range(0x300, _LAST_MARK + 1) if unicodedata.combining(chr(c))) + "]"
    return re.compile(rf"({mark}{{{MAX_MARKS}}}){mark}+")


def _tokens(text: str, *, run_end: bool) -> list[str]:
    text = text or ""
    if text.isascii():
        return [word.lower() for word in _TOKEN.findall(text)]
    spelled, letter = _spelled()
    out: list[str] = []
    for word in spelled.findall(_UNWRITTEN.sub("", _composed(text))):
        word = word.lower()
        if word.isascii():
            out.append(word)
            continue
        for run in _SCRIPT_RUN.finditer(word):
            letters = letter.findall(run.group(0)) if run.group(1) else []
            if len(letters) > 1:
                out.extend(a + b for a, b in zip(letters, letters[1:]))
                if run_end:
                    out.append(letters[-1])
            else:
                out.append(run.group(0))
    return out


def tokens(text: str) -> list[str]:
    """The tokens a text is indexed under."""
    return _tokens(text, run_end=True)


def query_terms(query: str, *, limit: int = MAX_TERMS, telling: bool = False) -> list[str]:
    """The query's terms in the order written (with `telling`, only its
    telling_terms); past `limit`, the longest are kept."""
    terms = [t for t in dict.fromkeys(_tokens(query, run_end=False))
             if len(t) >= MIN_TERM_CHARS or _SCRIPT_RUN.fullmatch(t).group(1)]
    if telling:
        terms = telling_terms(terms)
    if len(terms) > limit:
        keep = set(sorted(terms, key=len, reverse=True)[:limit])
        terms = [t for t in terms if t in keep]
    return terms


def telling_terms(terms: Sequence[str]) -> list[str]:
    """The terms that say what a query is about: without the words any English
    text holds. Two texts that share only those have nothing in common."""
    return [term for term in terms if term not in COMMON_WORDS]


def cut(query: str, chars: int) -> str:
    """The start of the query, at most `chars` characters of it, without the
    word that would be cut in two. As written up to there."""
    if len(query) <= chars:
        return query
    head = query[:chars]
    if not query[chars].isspace():
        head = head.rsplit(None, 1)[0] if len(head.split(None, 1)) > 1 else head
    return head.rstrip()


def wording(query: str, words: int) -> str:
    """What a query's words are read from: its first `words` ones, composed.
    Composing puts the marks on a letter in order, which takes n * n steps
    for n of them: those past MAX_MARKS are left out first."""
    parts = query.split(None, words)
    if len(parts) > words:
        query = query[:len(query) - len(parts[-1])].rstrip()
    return query if query.isascii() else _composed(_too_many_marks().sub(r"\1", query))


def query_words(query: str) -> list[str]:
    """The query's words as written (quotes and stars dropped): for the
    identifier index and for snippets."""
    return [w for w in (_QUOTE_OR_STAR.sub("", word).strip() for word in _composed(query or "").split()) if w]


def identifier_words(query: str) -> list[str]:
    """The words an identifier index is asked for, as substrings, each once. A
    chunk must hold every one, so a query of more than MAX_IDENTIFIER_WORDS is
    prose and asks for none, and so does one with a word longer than any identifier."""
    words = list(dict.fromkeys(w for w in query_words(query) if len(w) >= MIN_IDENTIFIER_QUERY_CHARS))
    return words if len(words) <= MAX_IDENTIFIER_WORDS and all(len(w) <= MAX_IDENTIFIER_CHARS for w in words) else []


def matched_terms(text: str, terms: Sequence[str], *, prefix_last: bool = False) -> int:
    """How many distinct terms the text holds."""
    if not terms:
        return 0
    held = set(tokens(text))
    typed = terms[-1] if prefix_last else None
    return sum(1 for term in dict.fromkeys(terms)
               if term in held or (term == typed and any(t.startswith(term) for t in held)))


def identifiers(text: str, limit: int = 200) -> list[str]:
    """Identifier-like words for the identifier index: names with an underscore
    or an inner capital, file names, paths, words mixing letters and digits."""
    seen: dict[str, None] = {}
    for match in _IDENT.finditer(_composed(text or "")):
        word = match.group(0).strip(_EDGE_PUNCTUATION)
        if len(word) < 4 or len(word) > MAX_IDENTIFIER_CHARS or word in seen:
            continue
        if ("_" in word or _INNER_CAPITAL.search(word) or _DOTTED.search(word) or "/" in word
                or (_DIGIT.search(word) and _LETTER.search(word))):
            seen[word] = None
            if len(seen) >= limit:
                break
    return list(seen)


def identifier_matches(idents: Iterable[str], words: Sequence[str]) -> bool:
    """Whether every word is a substring of the identifiers (case as written)."""
    joined = " ".join(idents)
    return bool(words) and all(w in joined for w in words)


def _bare(word: str) -> str:
    """The word without the punctuation around it. Never by an expression that
    ends in `$`: it starts anew at every character of a run inside the word."""
    start, end = 0, len(word)
    while start < end and not (word[start].isalnum() or word[start] == "_"):
        start += 1
    while end > start and not (word[end - 1].isalnum() or word[end - 1] == "_"):
        end -= 1
    return word[start:end]


def snippet_words(query: str) -> list[tuple[str, str]]:
    """What the snippets of a search are looked for by, made once for all of
    them: each word in lower case, as written and without its punctuation."""
    return list(dict.fromkeys((word.lower(), _bare(word).lower()) for word in query_words(query)))


def snippet(text: str, query: str, window: int = SNIPPET_CHARS) -> str:
    """A window of the text around the first query word, plain."""
    return snippet_of(text, snippet_words(query), window)


def snippet_of(text: str, words: Sequence[tuple[str, str]], window: int = SNIPPET_CHARS) -> str:
    """snippet() for a query's snippet_words."""
    flat = " ".join((text or "").split())
    if len(flat) <= window:
        return flat
    lower = flat.lower()
    at = -1
    for word, bare in words:
        found = lower.find(word)
        if found < 0 and bare and bare != word:
            found = lower.find(bare)
        if found >= 0 and (at < 0 or found < at):
            at = found
    if at < 0:
        return flat[:window].rstrip() + "…"
    start = max(0, min(at - window // 3, len(flat) - window))
    end = min(len(flat), start + window)
    return ("…" if start > 0 else "") + flat[start:end].strip() + ("…" if end < len(flat) else "")
