"""What a person finds, on a made-up account with granite (search_fixture.py):
at least what the Mac's own index found before encoding_library
(fixtures/search_answers.json). Needs ENGINE_TEST_MODELS_DIR."""
import unittest

from hosts.mac import rag
from hosts.mac.routes import search as routes
from hosts.mac.tests import search_fixture as fx
from hosts.mac.tests.harness import MODELS_DIR
from hosts.mac.tests.search_case import SearchCase, no_network

KINDS = {fx.MESSAGES: ["conversation"], fx.MEMORY: ["memory"], fx.INSTRUCTION: ["instruction"], fx.PART: ["part"],
         fx.AGENT: list(rag.AGENT_DATA_KINDS)}


def rank(items, wanted):
    return next((n for n, item in enumerate(items, 1) if item in wanted), None)


@unittest.skipUnless(MODELS_DIR, "ENGINE_TEST_MODELS_DIR names no model folder")
class AnswersTest(SearchCase):
    MODELS_DIR = MODELS_DIR

    def setUp(self):
        super().setUp()
        fx.write_account(self.store)
        for kind, documents in fx.agent_documents().items():
            for raw in documents:
                self.index.put_agent_document(**routes._agent_doc(kind, raw))
        with no_network():
            self.settle()
        self.assertEqual(self.index.waiting_in_all(), 0)

    def answers(self, query, where):
        """[(item, by its words, cosine)], best first."""
        account = rag.AGENT_DATA if where == fx.AGENT else fx.ACCOUNT
        hits, mode, _ = self.index.find(query, account, kinds=KINDS[where], top_n=50)
        self.assertEqual(mode, "hybrid")
        best = {}
        for hit in hits:
            item = f"{hit.ref.kind}:{hit.ref.key}" if where == fx.AGENT else hit.ref.key
            words, cosine = best.get(item, (False, None))
            best[item] = (words or hit.keyword_rank is not None, max(filter(None, (cosine, hit.cosine)), default=None))
        return [(item, *found) for item, found in best.items()]

    def test_every_question_finds_its_item_at_least_as_high_as_before(self):
        before = {(row["question"], row["where"]): [hit["item"] for hit in row["hits"]] for row in fx.recorded()["answers"]}
        for query, where, wanted in fx.QUESTIONS:
            with self.subTest(query):
                found = self.answers(query, where)
                if wanted:
                    at = rank([item for item, *_ in found], wanted)
                    self.assertIsNotNone(at, found[:3])
                    self.assertLessEqual(at, max(1, rank(before[query, where], wanted) or 99), found[:3])

    def test_the_tool_and_the_recall_find_what_they_found_before(self):
        for row, (query, where, wanted) in zip(fx.recorded()["answers"], fx.QUESTIONS):
            with self.subTest(query):
                self.assertEqual((row["question"], row["where"]), (query, where))
                if where == fx.MESSAGES:
                    before = row["tool"]
                    found = [r["entity"]["message_key"] for r in self.port.knowledge(fx.ACCOUNT, query, top_n=5, min_score=0.6)]
                elif where == fx.MEMORY:
                    before = row["recall"]
                    found = [key for key, _ in self.port.memories(fx.ACCOUNT, query, top_k=4, min_score=0.5, among=list(fx.MEMORIES))]
                else:
                    continue
                if any(key.startswith("Q-") for key in wanted):
                    self.assertFalse(set(wanted) & set(found), "a question without a reply is no source")
                elif wanted:
                    self.assertLessEqual(rank(list(dict.fromkeys(found)), wanted) or 99, rank(before, wanted) or 99, found)
                else:
                    self.assertLessEqual(len(found), 2, "a question nothing here answers: what the floor is for")

    def test_the_floor_hides_no_item_a_question_means(self):
        """hosts.mac.rag.FLOORS. Measured with granite int8 on the 37 questions with a right item: right items lie at
        0.727 to 0.98, wrong ones reach 0.832, so no floor parts them. 0.70 hides no right item and leaves 282 of 526
        wrong hits."""
        lowest = min(cosine for query, where, wanted in fx.QUESTIONS for item, _, cosine in self.answers(query, where)
                     if item in wanted and cosine is not None)
        self.assertGreater(lowest - rag.FLOORS[rag.GRANITE], 0.02)


if __name__ == "__main__":
    unittest.main()
