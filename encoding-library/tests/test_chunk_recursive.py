"""core.chunk.recursive cuts a text exactly as the Lambda's splitter does
(LangChain's RecursiveCharacterTextSplitter.from_tiktoken_encoder), and loads
its encoding from a folder with no network."""
import inspect
import json
import os
import random
import re
import socket
import string
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

from encoding_library.core.chunk import recursive
from encoding_library.core.registry import ENCODER, SPLITTER, ChunkParams
from encoding_library.core.types import Chunk

SIZES = ((1000, 200), (450, 50), (256, 0), (64, 16))
SMALL_SIZES = ((8, 3), (5, 0), (3, 3), (2, 1), (1, 0))
SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src")

_TOPICS = ("blood pressure", "the release plan", "a failing test", "the quarterly report", "sleep", "the grant",
           "an invoice", "the migration", "a recipe", "the lease", "physical therapy", "the interview")
_VERBS = ("reviewed", "postponed", "summarised", "questioned", "approved", "rewrote", "measured", "forgot")


def _sentence(rng: random.Random, index: int) -> str:
    return (f"Item {index}: {rng.choice(('Maya', 'Tomasz', 'the team', 'Dr. Okafor'))} {rng.choice(_VERBS)} "
            f"{rng.choice(_TOPICS)} on day {rng.randint(1, 365)}, and {rng.choice(_TOPICS)} came up again.")


def _chat(rng: random.Random, turns: int) -> str:
    lines = []
    for turn in range(turns):
        lines.append(f"User: {_sentence(rng, turn)} What should happen next?")
        lines.append("Assistant: " + " ".join(_sentence(rng, turn * 10 + n) for n in range(rng.randint(1, 6))))
    return "\n".join(lines)


def _markdown(rng: random.Random, sections: int) -> str:
    parts = ["# Notes from the week\n"]
    for section in range(sections):
        parts.append(f"## Section {section}: {rng.choice(_TOPICS)}\n")
        parts.append(" ".join(_sentence(rng, section * 100 + n) for n in range(rng.randint(2, 9))) + "\n")
        parts.append("\n".join(f"- {_sentence(rng, n)}" for n in range(rng.randint(2, 7))) + "\n")
        parts.append("\n".join(f"{n + 1}. **{rng.choice(_TOPICS)}**: {rng.choice(_VERBS)}" for n in range(4)) + "\n")
        if section % 3 == 0:
            parts.append("> " + _sentence(rng, section) + "\n\n---\n")
    return "\n".join(parts)


def _code(rng: random.Random, functions: int) -> str:
    parts = ["Here is the module:\n", "```python", "import os", "", ""]
    for n in range(functions):
        parts += [f"def handler_{n}(event, context=None):", f'    """{_sentence(rng, n)}"""',
                  f"    value = event.get('key_{n}', {rng.randint(0, 9999)})",
                  "    for index in range(value):", "        if index % 2 == 0:",
                  f"            print(f'{{index}}: {rng.choice(_TOPICS)}')", "\treturn value  # a tab-indented line", "", ""]
    parts += ["```", "", "And a shell line:", "", "```sh", "grep -rn 'x' . | sort -u > /tmp/out.txt", "```"]
    return "\n".join(parts)


def _cjk(rng: random.Random, sentences: int) -> str:
    pieces = ("今天的会议讨论了发布计划。", "患者的血压在早晨较高。", "来週の火曜日に面接があります。", "これはテストの文章です。",
              "회의는 내일 오전에 다시 열립니다.", "混合 English と日本語 in one line。", "数据迁移需要三天时间，\n然后再验证。")
    return "".join(rng.choice(pieces) + rng.choice(("", "", "\n", "\n\n", " ")) for _ in range(sentences))


def _emoji(rng: random.Random, groups: int) -> str:
    pieces = ("😀", "👩‍👩‍👧‍👦", "🇵🇱", "👍🏽", "e\u0301", "a\u0308\u0323", "n\u0303o", "क्षि", "🧑‍⚕️ saw the patient", "ok",
              "\u200b", "\u00a0", "ﬁ", "Ω≈ç√", "\ud83d")
    return "".join(rng.choice(pieces) + rng.choice((" ", " ", "", "\n")) for _ in range(groups))


def _blob(min_tokens: int) -> str:
    rng = random.Random(5)
    encoding = recursive.encoding(ENCODER)
    blob = "".join(rng.choices(string.ascii_letters + string.digits + "+/", k=min_tokens * 2))
    while len(encoding.encode_ordinary(blob)) < min_tokens:
        blob += "".join(rng.choices(string.ascii_letters + string.digits, k=min_tokens))
    return blob


def _large(min_bytes: int) -> str:
    rng = random.Random(11)
    parts = []
    while sum(len(p.encode("utf-8")) for p in parts) < min_bytes:
        parts += [_markdown(rng, 4), _chat(rng, 6), _code(rng, 3), _cjk(rng, 20)]
    return "\n\n".join(parts)


def corpus() -> dict[str, str]:
    rng = random.Random(3)
    docs = {
        "empty": "",
        "space": " ",
        "newlines": "\n\n\n",
        "mixed whitespace": " \t \r\n \n\n  ",
        "one word": "hello",
        "padded word": "  \n\nhello\n\n  ",
        "short chat": _chat(rng, 2),
        "long chat": _chat(rng, 60),
        "markdown": _markdown(rng, 25),
        "code": _code(rng, 30),
        "cjk": _cjk(rng, 400),
        "emoji and combining": _emoji(rng, 900),
        "crlf": _markdown(rng, 12).replace("\n", "\r\n"),
        "crlf chat": _chat(rng, 20).replace("\n", "\r\n"),
        "one long line": " ".join(_sentence(rng, n) for n in range(400)),
        "long lines, no paragraphs": "\n".join(" ".join(_sentence(rng, n) for n in range(60)) for _ in range(8)),
        "runs of separators": "a\n\n\n\nb \n \n c\n\n \n\nd" * 80,
        "blob": _blob(5000),
        "blob inside prose": _sentence(rng, 1) + "\n\n" + _blob(1500) + " " + _sentence(rng, 2),
        "100 kB": _large(100_000),
    }
    assert len(docs["100 kB"].encode("utf-8")) >= 100_000
    return docs


def setUpModule():
    try:
        recursive.encoding(ENCODER)
    except Exception as e:
        raise unittest.SkipTest(f"tiktoken's {ENCODER} encoding is not here (no network and no tiktoken cache): "
                                f"{type(e).__name__}") from None


def _langchain(size: int, overlap: int):
    try:
        from langchain_text_splitters import RecursiveCharacterTextSplitter
    except ImportError:
        raise unittest.SkipTest("langchain-text-splitters is not installed (the dev extra has it)") from None
    return RecursiveCharacterTextSplitter.from_tiktoken_encoder(chunk_size=size, chunk_overlap=overlap)


class ParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.docs = corpus()

    def test_the_encoder_is_the_one_langchain_counts_with_by_default(self):
        from langchain_text_splitters import RecursiveCharacterTextSplitter

        default = inspect.signature(RecursiveCharacterTextSplitter.from_tiktoken_encoder).parameters["encoding_name"]
        self.assertEqual(default.default, ENCODER)
        self.assertEqual(ChunkParams().encoder, ENCODER)

    def test_every_document_at_every_size_is_cut_as_langchain_cuts_it(self):
        for size, overlap in SIZES:
            reference = _langchain(size, overlap)
            for name, text in self.docs.items():
                with self.subTest(doc=name, size=size, overlap=overlap):
                    self.assertEqual(recursive.split(text, ChunkParams(size, overlap)), reference.split_text(text))

    def test_the_lambdas_chunker_class_gives_the_same_chunks(self):
        from encoding_library.chunkers.enums import RecursiveTechnique
        from encoding_library.chunkers.recursive_chunker import RecursiveChunker

        for size, overlap in SIZES:
            lambdas = RecursiveChunker(technique=RecursiveTechnique.TOKEN, chunk_size=size, chunk_overlap=overlap)
            for name in ("long chat", "markdown", "crlf", "cjk", "blob inside prose"):
                with self.subTest(doc=name, size=size):
                    self.assertEqual(recursive.split(self.docs[name], ChunkParams(size, overlap)),
                                     lambdas.chunk(self.docs[name]))

    def test_the_defaults_are_the_lambdas_defaults(self):
        from encoding_library.chunkers.recursive_chunker import RecursiveChunker
        from encoding_library.chunkers.enums import RecursiveTechnique

        text = self.docs["100 kB"]
        self.assertEqual(recursive.split(text, ChunkParams()), RecursiveChunker(RecursiveTechnique.TOKEN).chunk(text))

    def test_tiny_sizes_where_a_single_character_fills_a_chunk(self):
        for size, overlap in SMALL_SIZES:
            reference = _langchain(size, overlap)
            for name in ("short chat", "emoji and combining", "mixed whitespace", "runs of separators", "crlf chat"):
                text = self.docs[name][:1500]
                with self.subTest(doc=name, size=size, overlap=overlap):
                    self.assertEqual(recursive.split(text, ChunkParams(size, overlap)), reference.split_text(text))

    def test_random_documents(self):
        rng = random.Random(2026)
        parts = ("alpha", "beta", "patient", "the", "of", "中文", "テスト", "😀", "e\u0301", "x" * 40, "\t", "\r\n", "\n",
                 "\n\n", "  ", " ", "```", "- ", "User:", "Assistant:")
        joins = (" ", " ", " ", "\n", "\n\n", "", "\r\n")
        for size, overlap in SIZES + SMALL_SIZES:
            reference = _langchain(size, overlap)
            for length in (1, 2, 7, 40, 300, 2500):
                text = "".join(rng.choice(parts) + rng.choice(joins) for _ in range(length))
                with self.subTest(size=size, overlap=overlap, length=length):
                    self.assertEqual(recursive.split(text, ChunkParams(size, overlap)), reference.split_text(text))

    def test_a_special_token_in_the_text_is_ordinary_text_here_and_in_the_lambda(self):
        from encoding_library.utils.embedding_utils import create_chunks

        text = "The model stops at <|endoftext|> and " + " ".join(f"word{n}" for n in range(200))
        with self.assertRaises(ValueError):
            _langchain(64, 16).split_text(text)
        chunks = recursive.split(text, ChunkParams(64, 16))
        self.assertIn("<|endoftext|>", chunks[0])
        self.assertGreater(len(chunks), 1)
        self.assertEqual(create_chunks(text, None, chunk_size=64, chunk_overlap=16), chunks)

    def test_the_100_kb_document_takes_no_longer_than_langchain(self):
        text = self.docs["100 kB"]
        reference = _langchain(1000, 200)

        def best(fn) -> float:
            times = []
            for _ in range(3):
                start = time.perf_counter()
                fn()
                times.append(time.perf_counter() - start)
            return min(times)

        ours = best(lambda: recursive.split(text, ChunkParams(1000, 200)))
        theirs = best(lambda: reference.split_text(text))
        self.assertLess(ours, theirs * 2 + 0.05, f"port {ours:.3f}s, LangChain {theirs:.3f}s")


class PortTest(unittest.TestCase):
    """`text` is made of words that each occur once, so a chunk has one place in it."""

    @classmethod
    def setUpClass(cls):
        rng = random.Random(17)
        words = []
        for n in range(9000):
            paragraph_break = 1 if n < 4500 else 6
            words.append(f"{rng.choice(('alpha', 'bravo', 'charlie', 'delta'))}{n};")
            words.append(rng.choices((" ", "\n", "\n\n"), weights=(100 - 8 - paragraph_break, 8, paragraph_break))[0])
        cls.text = "".join(words[:-1])
        cls.count = staticmethod(lambda piece: len(recursive.encoding(ENCODER).encode_ordinary(piece)))

    def spans(self, chunks):
        spans = []
        for piece in chunks:
            self.assertEqual(self.text.count(piece), 1)
            start = self.text.index(piece)
            spans.append((start, start + len(piece)))
        return spans

    def test_the_same_text_gives_the_same_chunks(self):
        first = recursive.split(self.text, ChunkParams(64, 16))
        self.assertEqual(recursive.split(self.text, ChunkParams(64, 16)), first)
        self.assertEqual(recursive.split(str(self.text.encode("utf-8"), "utf-8"), ChunkParams(64, 16)), first)
        self.assertNotEqual(recursive.split(self.text, ChunkParams(65, 16)), first)

    def test_chunks_are_numbered_from_zero_with_no_gap(self):
        chunks = recursive.chunk(self.text, ChunkParams(64, 16))
        self.assertGreater(len(chunks), 10)
        self.assertEqual([c.n for c in chunks], list(range(len(chunks))))
        self.assertEqual([c.text for c in chunks], recursive.split(self.text, ChunkParams(64, 16)))
        self.assertIsInstance(chunks[0], Chunk)

    def test_never_an_empty_chunk(self):
        for name, text in corpus().items():
            for size, overlap in ((64, 16), (8, 3), (1, 0)):
                with self.subTest(doc=name, size=size):
                    self.assertTrue(all(recursive.split(text[:4000], ChunkParams(size, overlap))))
        for nothing in ("", " ", "\n\n", " \t\r\n ", None):
            self.assertEqual(recursive.chunk(nothing, ChunkParams(64, 16)), [])

    def test_chunks_are_stripped_and_in_the_texts_order(self):
        for size, overlap in SIZES:
            chunks = recursive.split(self.text, ChunkParams(size, overlap))
            spans = self.spans(chunks)
            with self.subTest(size=size, overlap=overlap):
                self.assertTrue(all(piece == piece.strip() for piece in chunks))
                self.assertEqual(spans, sorted(spans))
                self.assertTrue(all(b[0] > a[0] and b[1] > a[1] for a, b in zip(spans, spans[1:])))

    def test_nothing_but_whitespace_is_left_out(self):
        for size, overlap in SIZES:
            spans = self.spans(recursive.split(self.text, ChunkParams(size, overlap)))
            with self.subTest(size=size, overlap=overlap):
                self.assertEqual((spans[0][0], spans[-1][1]), (0, len(self.text)))
                for (_, end), (next_start, _) in zip(spans, spans[1:]):
                    self.assertEqual(self.text[end:max(end, next_start)].strip(), "")

    def test_the_overlap_is_bounded_and_whole_words(self):
        """Counted with the separator a piece starts with, which the chunk's strip removed."""
        for size, overlap in SIZES + ((64, 64), (64, 1)):
            spans = self.spans(recursive.split(self.text, ChunkParams(size, overlap)))
            repeated = [(next_start, end) for (_, end), (next_start, _) in zip(spans, spans[1:]) if next_start < end]
            with self.subTest(size=size, overlap=overlap):
                for start, end in repeated:
                    self.assertLessEqual(self.count(self.text[start - 1:end]), overlap)
                    self.assertTrue(self.text[start - 1].isspace())
                self.assertEqual(bool(repeated), overlap >= 4)

    def test_a_chunk_is_within_the_size(self):
        """Counted with the separator its first piece starts with."""
        for size, overlap in SIZES:
            spans = self.spans(recursive.split(self.text, ChunkParams(size, overlap)))
            with self.subTest(size=size, overlap=overlap):
                self.assertTrue(all(self.count(self.text[max(0, start - 1):end]) <= size for start, end in spans))
                self.assertGreater(max(self.count(self.text[start:end]) for start, end in spans), size * 0.8)

    def test_merge_keeps_every_piece_within_the_size_and_repeats_at_most_the_overlap(self):
        rng = random.Random(23)
        for size, overlap in ((10, 0), (10, 3), (10, 10), (50, 7), (3, 1)):
            pieces = [f"<{n}>" for n in range(400)]
            lengths = [rng.randint(1, size - 1) for _ in pieces]
            length_of = dict(zip(pieces, lengths))
            chunks = [[f"<{part}" for part in c.split("<") if part] for c in recursive._merge(pieces, lengths, size, overlap)]
            with self.subTest(size=size, overlap=overlap):
                self.assertEqual(list(dict.fromkeys(p for c in chunks for p in c)), pieces)
                for members in chunks:
                    self.assertLessEqual(sum(length_of[p] for p in members), size)
                    self.assertEqual(members, pieces[pieces.index(members[0]):pieces.index(members[0]) + len(members)])
                for before, after in zip(chunks, chunks[1:]):
                    shared = [p for p in after if p in before]
                    self.assertLessEqual(sum(length_of[p] for p in shared), overlap)
                    self.assertEqual(shared, before[len(before) - len(shared):])
                    self.assertGreater(pieces.index(after[-1]), pieces.index(before[-1]))

    def test_sizes_no_splitter_can_honour_are_refused(self):
        for size, overlap in ((0, 0), (-1, 0), (10, -1), (10, 11)):
            with self.subTest(size=size, overlap=overlap), self.assertRaises(ValueError):
                recursive.split("some text", ChunkParams(size, overlap))
        self.assertEqual(recursive.split("some text", ChunkParams(10, 10)), ["some text"])

    def test_another_splitters_parameters_are_refused(self):
        self.assertEqual(ChunkParams().splitter, SPLITTER)
        with self.assertRaises(ValueError):
            recursive.split("some text", ChunkParams(64, 16, splitter="semantic/v1"))

    def test_rag_chunk_uses_this_chunker(self):
        from encoding_library.adapters.memory import MemoryText
        from encoding_library.core.config import RagConfig
        from encoding_library.core.rag import Rag, embed_everything

        rag = Rag(RagConfig(), text=MemoryText(), may_embed=embed_everything)
        self.assertEqual(rag.chunk(self.text, ChunkParams(64, 16)), recursive.chunk(self.text, ChunkParams(64, 16)))
        self.assertEqual(rag.chunk(self.text), recursive.chunk(self.text, ChunkParams()))


class EncodingCacheTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.addCleanup(recursive.forget_encodings)
        rng = random.Random(29)
        self.text = _markdown(rng, 6) + "\n\n" + _cjk(rng, 30) + "\n\n" + _emoji(rng, 60) + "\n\n" + _chat(rng, 8)

    def test_export_writes_the_two_files_the_folder_needs(self):
        written = recursive.export_encoding(self.folder.name)
        self.assertEqual(sorted(os.path.basename(p) for p in written), [f"{ENCODER}.json", f"{ENCODER}.tiktoken"])
        self.assertEqual(sorted(os.listdir(self.folder.name)), [f"{ENCODER}.json", f"{ENCODER}.tiktoken"])
        with open(os.path.join(self.folder.name, f"{ENCODER}.json"), encoding="utf-8") as f:
            manifest = json.load(f)
        self.assertEqual(manifest["name"], ENCODER)
        self.assertEqual(set(manifest), {"name", "pat_str", "special_tokens", "sha256"})
        self.assertEqual(recursive.export_encoding(self.folder.name), written)

    def test_the_exported_encoding_counts_as_tiktokens_own(self):
        recursive.export_encoding(self.folder.name)
        own, exported = recursive.encoding(ENCODER), recursive.encoding(ENCODER, self.folder.name)
        self.assertIsNot(own, exported)
        for text in (self.text, "", " ", "<|endoftext|>", "\ud83d", _blob(300)):
            self.assertEqual(exported.encode_ordinary(text), own.encode_ordinary(text))

    def test_chunks_from_the_folder_with_the_network_cut(self):
        expected = {sizes: recursive.split(self.text, ChunkParams(*sizes)) for sizes in SIZES}
        recursive.export_encoding(self.folder.name)
        recursive.forget_encodings()
        environment = dict(os.environ)

        def no_network(*args, **kwargs):
            raise OSError("the network is cut in this test")

        with mock.patch.object(socket, "socket", side_effect=no_network), \
                mock.patch.object(socket, "create_connection", side_effect=no_network), \
                mock.patch("tiktoken.get_encoding", side_effect=AssertionError("tiktoken's own loader was used")):
            for sizes in SIZES:
                with self.subTest(sizes=sizes):
                    self.assertEqual(recursive.split(self.text, ChunkParams(*sizes), cache_dir=self.folder.name),
                                     expected[sizes])
                    self.assertEqual(recursive.chunk(self.text, ChunkParams(*sizes), cache_dir=self.folder.name),
                                     [Chunk(n, t) for n, t in enumerate(expected[sizes])])
        self.assertEqual(dict(os.environ), environment)

    def test_a_fresh_process_with_no_network_and_no_tiktoken_cache_chunks_from_the_folder(self):
        expected = recursive.split(self.text, ChunkParams(64, 16))
        recursive.export_encoding(self.folder.name)
        probe = (
            "import json, os, socket, sys\n"
            "def cut(*a, **k):\n"
            "    raise OSError('the network is cut in this test')\n"
            "class Cut(socket.socket):\n"
            "    def __init__(self, *a, **k):\n"
            "        cut()\n"
            "socket.socket = Cut\n"
            "socket.create_connection = cut\n"
            "socket.getaddrinfo = cut\n"
            "before = dict(os.environ)\n"
            "from encoding_library.core.chunk import recursive\n"
            "from encoding_library.core.registry import ChunkParams\n"
            "text = json.loads(sys.stdin.read())\n"
            "chunks = recursive.split(text, ChunkParams(64, 16), cache_dir=sys.argv[1])\n"
            "try:\n"
            "    recursive.split(text, ChunkParams(64, 16))\n"
            "    without = 'loaded'\n"
            "except Exception as e:\n"
            "    without = 'failed'\n"
            "print(json.dumps({'chunks': chunks, 'without': without, 'environment': dict(os.environ) == before}))\n"
        )
        with tempfile.TemporaryDirectory() as empty:
            env = {**os.environ, "TIKTOKEN_CACHE_DIR": empty, "DATA_GYM_CACHE_DIR": empty, "PYTHONPATH": SRC,
                   "PYTHONIOENCODING": "utf-8"}
            done = subprocess.run([sys.executable, "-c", probe, self.folder.name], input=json.dumps(self.text).encode("ascii"),
                                  capture_output=True, env=env, timeout=120)
            self.assertEqual(done.returncode, 0, done.stderr[-2000:].decode("utf-8", "replace"))
            out = json.loads(done.stdout)
            self.assertEqual(os.listdir(empty), [])
        self.assertEqual(out["chunks"], expected)
        self.assertEqual(out["without"], "failed", "the probe did not cut the network")
        self.assertTrue(out["environment"])

    def test_a_folder_without_the_export_is_an_error_not_a_download(self):
        with mock.patch("tiktoken.get_encoding", side_effect=AssertionError("tiktoken's own loader was used")):
            with self.assertRaises(recursive.EncodingUnavailable) as raised:
                recursive.split(self.text, ChunkParams(64, 16), cache_dir=self.folder.name)
        self.assertEqual(raised.exception.code, "not_exported")
        self.assertNotIn(self.folder.name, str(raised.exception))

    def test_a_changed_file_is_refused(self):
        ranks, manifest = recursive.export_encoding(self.folder.name)
        with open(ranks, "ab") as f:
            f.write(b"eA== 99999\n")
        with self.assertRaises(recursive.EncodingUnavailable) as raised:
            recursive.encoding(ENCODER, self.folder.name)
        self.assertEqual(raised.exception.code, "corrupt")
        recursive.export_encoding(self.folder.name)
        with open(manifest, "w", encoding="utf-8") as f:
            f.write("{not json")
        with self.assertRaises(recursive.EncodingUnavailable) as raised:
            recursive.encoding(ENCODER, self.folder.name)
        self.assertEqual(raised.exception.code, "corrupt")

    def test_an_encoder_name_cannot_leave_the_folder(self):
        for name in ("../gpt2", "a/b", "", "gpt2\n", "..", None):
            with self.subTest(name=name):
                with self.assertRaises(recursive.EncodingUnavailable) as raised:
                    recursive.encoding(name, self.folder.name)
                self.assertEqual(raised.exception.code, "bad_name")
                with self.assertRaises(recursive.EncodingUnavailable):
                    recursive.export_encoding(self.folder.name, name)
        self.assertEqual(os.listdir(self.folder.name), [])

    def test_an_encoding_is_loaded_once_per_encoder_and_folder_across_threads(self):
        recursive.export_encoding(self.folder.name)
        recursive.forget_encodings()
        loads = []
        real = recursive._from_cache

        def slow(cache_dir, encoder):
            loads.append((cache_dir, encoder))
            time.sleep(0.05)
            return real(cache_dir, encoder)

        found, errors = [], []

        def work():
            try:
                found.append(recursive.encoding(ENCODER, self.folder.name))
                recursive.split(self.text, ChunkParams(64, 16), cache_dir=self.folder.name)
            except Exception as e:
                errors.append(e)

        with mock.patch.object(recursive, "_from_cache", side_effect=slow):
            threads = [threading.Thread(target=work) for _ in range(12)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            self.assertEqual(errors, [])
            self.assertEqual(loads, [(self.folder.name, ENCODER)])
            self.assertEqual(len({id(e) for e in found}), 1)
            with tempfile.TemporaryDirectory() as other:
                recursive.export_encoding(other)
                self.assertIsNot(recursive.encoding(ENCODER, other), found[0])
            self.assertEqual(len(loads), 2)

    def test_the_module_reads_no_environment_and_imports_no_driver_at_import(self):
        probe = ("import sys\n"
                 "import encoding_library.core.chunk.recursive\n"
                 "print(','.join(sorted(m for m in ('tiktoken', 'langchain_text_splitters', 'langchain_core', 'requests')"
                 " if m in sys.modules)))\n")
        done = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True,
                              env={**os.environ, "PYTHONPATH": SRC})
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        self.assertEqual(done.stdout.strip(), "")
        with open(recursive.__file__, encoding="utf-8") as f:
            source = f.read()
        self.assertIsNone(re.search(r"^\s*(import|from)\s+langchain", source, re.MULTILINE))
        self.assertIsNone(re.search(r"^(import|from)\s+tiktoken", source, re.MULTILINE))


if __name__ == "__main__":
    unittest.main()
