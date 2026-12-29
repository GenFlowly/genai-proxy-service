"""The /search question the proxy asks and the answer it reads
(genai-proxy-server/src/test/resources/search): the proxy's tests write the one
and decode the other, so neither side can change them alone.

The answer is what the unified index gives. Today's collections answer in the
same shape, without `mode`."""
import asyncio
import json
import unittest
from pathlib import Path
from unittest.mock import patch

from ports.cloud import rag as unified_index
from routes.search import SearchRequest, search
from tests.search_fixture import ME, _cluster, ask_today
from tests.service_auth_support import signed_call
from tests.unified_index import Index

CONTRACT = Path(__file__).resolve().parents[2] / "genai-proxy-server" / "src" / "test" / "resources" / "search"
REQUEST = json.loads((CONTRACT / "shared_instructions.request.json").read_text())
ANSWER = json.loads((CONTRACT / "shared_instructions.answer.json").read_text())
PART_FAILED = json.loads((CONTRACT / "part_failed.answer.json").read_text())


def _kinds(hit: dict) -> dict[str, type]:
    return {name: type(value) for name, value in hit.items()}


class SearchContractTest(unittest.TestCase):
    def setUp(self):
        index = Index().installed(self, answers="search")
        index.add("CU1", "instruction", "INS-both", "review the sources of each claim", cosine=0.8, title="Reviewer")
        index.add("CU1", "instruction", "INS-meaning", "check every citation", cosine=0.75, title="Citations")
        index.add("CU2", "instruction", "INS-words", "sources to review first", title="Sources")
        index.add("CU2", "instruction", "INS-unlisted", "review sources in secret", cosine=1.0)
        index.key_for("CU1")

    def answer(self) -> dict:
        return asyncio.run(signed_call(search, SearchRequest(**REQUEST)))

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

    def test_todays_collections_answer_in_the_same_shape(self):
        shapes = {hit["match"]: _kinds(hit) for hit in ANSWER["results"]}
        with patch.dict("os.environ", {unified_index.ANSWERS: ""}):
            by_meaning, by_words = ask_today("blood pressure")[0], ask_today("pressure", keyless=True)[0]
        self.assertEqual(_kinds(by_meaning), shapes["semantic"])
        self.assertEqual(_kinds(by_words), shapes["keyword"])

    def test_todays_collections_say_that_a_part_of_the_search_failed(self):
        client = _cluster()
        with patch.dict("os.environ", {unified_index.ANSWERS: ""}), patch("routes.search.get_milvus_client", return_value=client), \
                patch("routes.search.customer_embedding_model"), patch("routes.search.create_embeddings", return_value=[]), \
                self.assertLogs("routes.search", "ERROR"):
            answer = asyncio.run(signed_call(search, SearchRequest(
                customer_id=ME, query="sight and one meal", types=["instructions"])))
        self.assertEqual(answer, PART_FAILED)


if __name__ == "__main__":
    unittest.main()
