"""Which words of a question a search bar needs. The proxy shows a hit only when it is still found in the item's
current text, by this same rule (IndexWords, held to the same file by CurrentTextTest): another rule here needs its
twin there."""
import json
import unittest
from pathlib import Path

from encoding_library.adapters._documents import instruction_text
from encoding_library.adapters.memory import MemoryText, MemoryVectors
from encoding_library.core import Doc, Rag, RagConfig, StaticRegistry, embed_everything
from encoding_library.core.search.policy import search_policy
from encoding_library.core.search.terms import query_terms
from encoding_library.core.types import Chunk

CASES = json.loads((Path(__file__).parent / "fixtures" / "search_words.json").read_text(encoding="utf-8"))["cases"]


class SearchWordsTest(unittest.TestCase):
    def test_the_terms_and_what_they_find_are_the_ones_the_proxy_knows(self):
        self.assertEqual({case["found"] for case in CASES}, {True, False})
        for case in CASES:
            text = MemoryText()
            body = instruction_text(case.get("name"), case["text"], case.get("category"), case.get("tags"))
            text.put(Doc("me", "instruction", "i", body), [Chunk(0, body)])
            rag = Rag(RagConfig(), text=text, vectors=MemoryVectors(), vendors={}, registry=StaticRegistry([]),
                      may_embed=embed_everything)
            with self.subTest(case["query"], text=case["text"]):
                self.assertEqual(query_terms(case["query"]), case["terms"])
                found = rag.search(["me"], case["query"], policy=search_policy(rag.config)).items
                self.assertEqual(bool(found), case["found"])


if __name__ == "__main__":
    unittest.main()
