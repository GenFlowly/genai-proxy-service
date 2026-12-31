"""The /search question the proxy asks and the answer it reads
(genai-proxy-server/src/test/resources/search): the proxy's tests write the one
and decode the other, so neither side can change them alone."""
import asyncio
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from ports.cloud import rag
from routes.search import SearchRequest, search
from tests.service_auth_support import signed_call
from tests.unified_index import Index

CONTRACT = Path(__file__).resolve().parents[2] / "genai-proxy-server" / "src" / "test" / "resources" / "search"
REQUEST = json.loads((CONTRACT / "shared_instructions.request.json").read_text())
ANSWER = json.loads((CONTRACT / "shared_instructions.answer.json").read_text())


class SearchContractTest(unittest.TestCase):
    def setUp(self):
        index = Index().installed(self)
        index.add("CU1", "instruction", "INS-both", "review the sources of each claim", cosine=0.8, title="Reviewer")
        index.add("CU1", "instruction", "INS-meaning", "check every citation", cosine=0.75, title="Citations")
        index.add("CU2", "instruction", "INS-words", "sources to review first", title="Sources")
        index.add("CU2", "instruction", "INS-unlisted", "review sources in secret", cosine=1.0)
        index.key_for("CU1")

    def answer(self) -> dict:
        return asyncio.run(signed_call(search, SearchRequest(**REQUEST)))

    def test_an_answer_of_which_a_part_failed_says_so_as_recorded(self):
        with patch.object(rag, "_target", side_effect=ConnectionError("away")):
            answer = asyncio.run(signed_call(search, SearchRequest(**{**REQUEST, "query": "sources"})))
        self.assertEqual({name: answer[name] for name in ("part_failed", "mode")},
                         {"part_failed": True, "mode": "keyword_only"})

    def test_the_request_has_no_field_the_engine_does_not_know(self):
        self.assertLessEqual(set(REQUEST), set(SearchRequest.model_fields))

    def test_the_route_gives_the_recorded_answer(self):
        self.maxDiff = None
        self.assertEqual(self.answer(), ANSWER)

    def test_the_recorded_answer_has_a_hit_of_each_way(self):
        ways = {hit["key"]: (hit["match"], hit["score"] is None) for hit in ANSWER["results"]}
        self.assertEqual(ways, {"INS-both": ("semantic", False), "INS-meaning": ("semantic", False),
                                "INS-words": ("keyword", True)})
        self.assertEqual(ANSWER["mode"], "hybrid")


if __name__ == "__main__":
    unittest.main()
