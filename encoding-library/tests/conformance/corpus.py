"""A synthetic corpus for the conformance suites: the same documents and the
same queries from the same seed, on every run and every machine.

    documents(count=300, seed=SEED) -> list[Document]   each with its chunks already cut
    queries()                       -> list[Query]      in eight shapes (SHAPES)
    load(index, docs=None)          -> int              puts every document; the chunks put
    fingerprint(docs)               -> str              changes when the corpus does

With every term required each query finds something but those of SHAPE_NOTHING;
with any term, those of SHAPE_PREFIX may find nothing either.

Nothing in it is a real name, place or record: the words are of a garden, a
kitchen, a workshop, the night sky, a harbour and a code base. It imports
the standard library and core.types only.
"""
import hashlib
import random
from dataclasses import dataclass
from typing import Optional, Sequence

from encoding_library.core.types import Chunk, Doc

SEED = 11
PARTITIONS = ("partition-a", "partition-b", "partition-c")
KINDS = ("conversation", "memory", "instruction", "part")
SCOPES = (None, "project-red", "project-green", "project-blue")
PARENTS = (None, "folder-one", "folder-two", "folder-three")

SHAPE_WORD = "word"
SHAPE_TWO_WORDS = "two_words"
SHAPE_QUESTION = "question"
SHAPE_IDENTIFIER = "identifier"
SHAPE_PREFIX = "prefix"
SHAPE_UNSPACED = "unspaced"
SHAPE_ACCENT = "accent"
SHAPE_NOTHING = "nothing"
SHAPES = (SHAPE_WORD, SHAPE_TWO_WORDS, SHAPE_QUESTION, SHAPE_IDENTIFIER, SHAPE_PREFIX, SHAPE_UNSPACED, SHAPE_ACCENT,
          SHAPE_NOTHING)

_COMMON = ("the and of to in a is for with on that this it as at by from we was are be when then after before each "
           "every some more should can will need use keep check note do how what why where which best way new "
           "first next last still again").split()
_TOPICS = {
    "garden": ("soil seed compost prune harvest tomato trellis mulch watering greenhouse seedling seedlings frost "
               "pollinator orchard drainage fertilizer perennial cutting graft vine vines herb basil sprout weed shade "
               "sunlight irrigation aphid lettuce pumpkin harvesting pruning spring autumn week").split(),
    "kitchen": ("recipe simmer whisk dough oven roast braise stock garlic onion skillet butter flour yeast saffron "
                "ladle broth marinade zest knead proof caramel glaze stew pepper cumin thyme café crème jalapeño "
                "sauté pantry simmering roasting").split(),
    "workshop": ("lathe chisel sandpaper varnish dovetail clamp plane grain joint mortise tenon sawdust mallet "
                 "router bevel jig bench vise sand sanding oak walnut maple veneer shellac hinge dowel").split(),
    "sky": ("telescope orbit nebula comet eclipse mount lens aperture tripod meteor planet lunar solar galaxy "
            "constellation azimuth eyepiece focal tracking exposure filter observatory telescopes zenith").split(),
    "harbour": ("harbor anchor tide compass mooring keel sail rudder buoy lighthouse current knot rope deck hull "
                "mast forecast swell low high channel berth anchorage tidal").split(),
    "code": ("deploy config server client request retry cache parser token schema migration queue worker timeout "
             "logging policy configured flushed endpoint payload index build release rollback cached caching "
             "parse settings manifest handler").split(),
}
_IDENTIFIERS = ("parse_config parse_config_file load_settings retry_request build_index flush_cache read_manifest "
                "MAX_RETRY_COUNT DEFAULT_TIMEOUT_MS retryPolicy HttpClient HttpClient2 JsonParser cacheWriter "
                "useEffect2 src/app/main.py src/app/config.yaml lib/utils/format_date.ts tests/test_parser.py "
                "docs/README.md utils.format_date config.yaml app.settings.load sha256sum v2beta1 utf8mb4 "
                "snake_case_name file.name.ext path/to/file").split()
_ODDITIES = ("it's", "e-mail", "re-run", "naïve", "日本語のテキスト", "設定ファイル", "emoji 🎉 word", "team@example.com",
             "https://example.com/docs/setup", "(see above)", "\"quoted\"", "50%", "a_b", "x = y + 1", "foo.bar()",
             "C'est", "NEAR", "AND", "über", "日本語", "日本語の文章を検索する", "機械学習の記事", "机器学习模型很有用", "검색어를 입력",
             "cafe\u0301", "jalapen\u0303o", "u\u0308ber", "über_index", "Größe2")
_CODE_LINES = ("def {a}(path): return {b}(path)", "{a} calls {b} before the {w} is {v}",
               "import {a}  # used by {b}", "see {a} and {b} for the {w} {v}", "{a}({b}) -> {w}",
               "if {a} > {b}: {w}.{v}()", "the {w} in {a} was {v} by {b}")
_SENTENCES = ("{c} {t} {c} {c} {t}", "{t} {c} {c} {u} {c} {t} {c}", "{c} {c} {t} {t} {c} {u}", "{t} {t} {c} {t}",
              "{c} {u} {c} {c} {t} {c} {c} {t} {c}", "{c} {t}")
_PARTITION_TOPICS = {
    "partition-a": ("garden", "garden", "code", "code", "kitchen", "sky"),
    "partition-b": ("kitchen", "kitchen", "workshop", "sky", "harbour", "code"),
    "partition-c": ("harbour", "workshop", "sky", "garden", "code", "code"),
}
_PARTITION_WEIGHTS = (5, 3, 2)
_KIND_CHUNKS = {"conversation": (2, 6), "memory": (1, 1), "instruction": (1, 3), "part": (1, 2)}
_CODE_SHARE = {"conversation": 0.15, "memory": 0.05, "instruction": 0.35, "part": 0.45}
_QUERIES = (
    (SHAPE_WORD, ("harvest", "compost", "telescope", "cache", "the", "café", "dovetail", "日本語のテキスト")),
    (SHAPE_TWO_WORDS, ("tomato trellis", "retry timeout", "garlic onion", "orbit eclipse", "soil drainage",
                       "config server", "sandpaper varnish", "harbor tide")),
    (SHAPE_QUESTION, ("how do I prune the tomato vines before frost",
                      "what is the best way to simmer stock with garlic",
                      "when should the cache be flushed after a deploy",
                      "why does the telescope need a new mount",
                      "where is the retry policy for the client configured",
                      "can we sand the dovetail joint before the varnish",
                      "which seedlings go in the greenhouse this week",
                      "how to anchor in the harbor at low tide")),
    (SHAPE_IDENTIFIER, ("parse_config", "HttpClient2", "src/app/main.py", "retryPolicy", "MAX_RETRY_COUNT",
                        "utils.format_date", "config.yaml", "load_settings cache")),
    (SHAPE_PREFIX, ("harv", "parse_con", "tele", "tomato trel", "src/app/ma")),
    (SHAPE_UNSPACED, ("検索", "文章", "学习", "模型", "語", "검색", "機械学習 記事")),
    (SHAPE_ACCENT, ("cafe\u0301", "jalapeño", "u\u0308ber", "über_index", "größe2")),
    (SHAPE_NOTHING, ("zzyzx", "qwertzuiop asdfghjkl", "nonexistent_identifier_xyz")),
)
# How many documents repeat a question's words, so that a question finds something when every term is required.
_PLANTED_PER_QUESTION = 3


@dataclass(frozen=True)
class Document:
    doc: Doc
    chunks: tuple[Chunk, ...]


@dataclass(frozen=True)
class Query:
    text: str
    shape: str


def queries() -> list[Query]:
    return [Query(text, shape) for shape, texts in _QUERIES for text in texts]


def _zipf(rng: random.Random, words: Sequence[str]) -> str:
    return rng.choices(words, weights=[1.0 / (rank + 1) for rank in range(len(words))], k=1)[0]


def _prose(rng: random.Random, topic: Sequence[str], other: Sequence[str], words: int) -> str:
    out: list[str] = []
    while len(out) < words:
        sentence = rng.choice(_SENTENCES)
        filled = [_zipf(rng, _COMMON) if part == "{c}" else _zipf(rng, topic) if part == "{t}" else rng.choice(other)
                  for part in sentence.split()]
        if rng.random() < 0.06:
            filled.insert(rng.randrange(len(filled) + 1), rng.choice(_ODDITIES))
        filled[0] = filled[0].capitalize()
        out.extend(filled[:-1] + [filled[-1] + rng.choice((".", ".", ",", ";", "?", "!"))])
    return " ".join(out)


def _code(rng: random.Random, topic: Sequence[str], lines: int) -> str:
    out = []
    for _ in range(lines):
        out.append(rng.choice(_CODE_LINES).format(a=_zipf(rng, _IDENTIFIERS), b=rng.choice(_IDENTIFIERS),
                                                  w=_zipf(rng, topic), v=rng.choice(topic)))
    return "\n".join(out)


def _chunk_text(rng: random.Random, topic: Sequence[str], other: Sequence[str], code_share: float) -> str:
    if rng.random() < code_share:
        return _code(rng, _TOPICS["code"], rng.randint(2, 9)) + "\n" + _prose(rng, topic, other, rng.randint(4, 30))
    return _prose(rng, topic, other, rng.choice((8, 15, 25, 40, 60, 90, 140)))


def _planted(rng: random.Random, question: str, topic: Sequence[str]) -> str:
    words = question.split() + [_zipf(rng, _COMMON) for _ in range(rng.randint(3, 20))] + [rng.choice(topic)]
    rng.shuffle(words)
    return " ".join(words) + "."


def documents(count: int = 300, seed: int = SEED) -> list[Document]:
    rng = random.Random(seed)
    questions = [q.text for q in queries() if q.shape == SHAPE_QUESTION]
    out: list[Document] = []
    for index in range(count):
        partition = rng.choices(PARTITIONS, weights=_PARTITION_WEIGHTS, k=1)[0]
        kind = KINDS[index % len(KINDS)]
        topics = _PARTITION_TOPICS[partition]
        topic, other = _TOPICS[rng.choice(topics)], _TOPICS[rng.choice(topics)]
        least, most = _KIND_CHUNKS[kind]
        texts = [_chunk_text(rng, topic, other, _CODE_SHARE[kind]) for _ in range(rng.randint(least, most))]
        if index < len(questions) * _PLANTED_PER_QUESTION:
            at = rng.randrange(len(texts))
            texts[at] = texts[at] + " " + _planted(rng, questions[index % len(questions)], topic)
        minute = index * 37
        created_at = None if index % 23 == 0 else (
            f"2026-{1 + (minute // 43200) % 12:02d}-{1 + (minute // 1440) % 28:02d}"
            f"T{(minute // 60) % 24:02d}:{minute % 60:02d}:00Z")
        doc = Doc(partition=partition, kind=kind, key=f"{kind}-{index:04d}", text="\n\n".join(texts),
                  version=1 + index % 3, created_at=created_at, scope=rng.choice(SCOPES), parent=rng.choice(PARENTS),
                  meta={"title": f"{kind} {index}", "ordinal": index})
        out.append(Document(doc, tuple(Chunk(n, text) for n, text in enumerate(texts))))
    return out


def load(index, docs: Optional[Sequence[Document]] = None) -> int:
    chunks = 0
    for document in documents() if docs is None else docs:
        index.put(document.doc, document.chunks)
        chunks += len(document.chunks)
    return chunks


def fingerprint(docs: Sequence[Document]) -> str:
    digest = hashlib.sha256()
    for document in docs:
        doc = document.doc
        fields = (doc.partition, doc.kind, doc.key, str(doc.version), str(doc.created_at), str(doc.scope),
                  str(doc.parent), *(f"{chunk.n}:{chunk.text}" for chunk in document.chunks))
        digest.update("\x1f".join(fields).encode("utf-8"))
        digest.update(b"\x1e")
    return digest.hexdigest()
