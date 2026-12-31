"""POST /search from the unified index."""
import asyncio
import json
import logging
import threading
import time
import unittest
from unittest.mock import patch

from encoding_library.core.net.time_limit import seconds_left
from fastapi import HTTPException
from ports.cloud import rag as unified_index
from routes.search import SearchRequest, search
from tests import search_fixture
from tests.search_fixture import DIMS, ME, MINE, THEIRS, THEM, EXPECTED, hash_vector, words_of
from tests.service_auth_support import signed_call
from tests.unified_index import FailingText, Index, Vendor, not_ready

FROM = {"instructions": {ME: ["INS-1", "INS-2", "INS-3", "INS-4"], THEM: ["INS-91"]},
        "parts": {ME: ["PRT-1", "PRT-2", "PRT-3"], THEM: ["PRT-91"]}}


class _Words(Vendor):
    """Embeds a question as the fixture's items are embedded."""

    def embed(self, texts, *, spec, key, **kw):
        result = super().embed(texts, spec=spec, key=key, **kw)
        return type(result)([hash_vector(text, DIMS) for text in texts], result.tokens, result.calls)


def fixture_index(config=None) -> Index:
    index = Index(config, dims=DIMS)
    index.vendor = _Words()
    index.rag.vendors = {"voyage": index.vendor}
    search_fixture.in_unified_index(index)
    return index


def ask(query="review the diff", customer=ME, **asked):
    return asyncio.run(signed_call(search, SearchRequest(customer_id=customer, query=query, **asked)))


def keys(answer) -> list[tuple[str, str]]:
    return [(r["type"], r["key"]) for r in answer["results"]]


class ExpectedTest(unittest.TestCase):
    """What there is a reason to find, a word of the question, is found."""

    TEXTS = {(search_fixture.wire_type(kind), parent or key): text for kind, key, parent, _, text in reversed(MINE + THEIRS)}

    def setUp(self):
        self.expected = json.loads(EXPECTED.read_text())
        self.index = fixture_index().installed(self)

    def found(self, how):
        """(question, what has to be found, what is found): items of the account's own and shared ones."""
        for query, expected in self.expected[how].items():
            now = keys(ask(query, types=["conversation", "memory"], top_n=20))
            for data_type in FROM:
                now += keys(ask(query, types=[data_type], allowed_from=FROM, top_n=20))
            yield query, expected, set(now)

    def test_by_words_just_that_is_found(self):
        for query, expected, now in self.found("by_words"):
            self.assertEqual({(data_type, key) for data_type, key, _, _ in expected}, now, query)
        self.assertEqual(self.index.vendor.asked, [])

    def test_with_a_key_only_what_is_under_the_floor_and_lacks_a_word_is_lost(self):
        self.index.key_for(ME)
        for query, expected, now in self.found("with_key"):
            for data_type, key, _, cosine in expected:
                if (data_type, key) in now:
                    continue
                self.assertLess(cosine, 0.6, (query, key))
                self.assertFalse(words_of(query) <= words_of(self.TEXTS[data_type, key]), (query, key))

    def test_nothing_of_another_customer_but_what_they_shared(self):
        self.index.key_for(ME)
        for query, _, now in self.found("with_key"):
            self.assertEqual({key for _, key in now} & {"CON-91", "MEM#91", "INS-92"}, set(), query)


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.index = fixture_index().installed(self)
        self.index.key_for(ME)

    def test_a_result_has_the_shape_the_proxy_reads(self):
        answer = ask("lower my blood pressure")
        first = answer["results"][0]
        self.assertEqual((answer["mode"], first["type"], first["key"], first["match"], first["score"], first["matched_chunks"]),
                         ("hybrid", "conversation", "CON-1", "keyword", None, 1))
        self.assertEqual(set(first), {"type", "key", "score", "snippet", "title", "created_at", "client", "matched_chunks",
                                      "source_collection", "match"})

    def test_an_instruction_and_a_part_come_with_their_chunk_as_it_was_indexed(self):
        body = "Sail to Lisbon and " + "then on along the coast " * 30 + "home."
        for kind, key in (("instruction", "INS-LONG"), ("part", "PRT-LONG")):
            self.index.add(ME, kind, key, f"Route\n\n{body}")
        found = {r["key"]: r["snippet"] for r in ask("Lisbon coast", top_n=20)["results"]}
        self.assertEqual((found["INS-LONG"], found["PRT-LONG"]), (f"Route\n\n{body}",) * 2)

    def test_a_conversation_comes_once(self):
        found = keys(ask("blood pressure"))
        self.assertEqual(found.count(("conversation", "CON-1")), 1)

    def test_an_allow_list_holds_for_the_customers_own_items_too(self):
        self.assertEqual(keys(ask(types=["instructions"], allowed_from={"instructions": {THEM: ["INS-91"]}})), [("instructions", "INS-91")])
        self.assertEqual({key for _, key in keys(ask(types=["instructions"], allowed_from=FROM))}, {"INS-1", "INS-91"})

    def test_a_key_is_found_in_its_holders_partition_only(self):
        for held in ({ME: ["INS-91"]}, {"": ["INS-91"]}, {}, {THEM: [""]}, {THEM: ["INS-1"]}):
            self.assertEqual(keys(ask(types=["instructions"], allowed_from={"instructions": held})), [], held)

    def test_an_empty_allow_list_is_nothing_and_embeds_nothing(self):
        for held in ({}, {ME: []}, {ME: [""]}):
            self.assertEqual(ask(types=["parts"], allowed_from={"parts": held}), {"results": []})
        self.assertEqual(self.index.vendor.asked, [])

    def test_what_the_index_cannot_answer_whole_is_refused(self):
        for asked in ({"types": ["memory", "secrets"]}, {"types": ["instructions", "memory"], "allowed_from": FROM}):
            with self.subTest(asked), self.assertRaises(HTTPException) as refused:
                ask(**asked)
            self.assertEqual((refused.exception.status_code, refused.exception.detail["code"]), (400, "INVALID_BODY"))
        self.assertEqual(self.index.vendor.asked, [])

    def test_a_key_that_is_no_unicode_is_refused(self):
        for asked in ({"query": "\ud83d"}, {"allowed_from": {"parts": {ME: ["\ud83d"]}}}, {"allowed_from": {"parts": {"\ud83d": ["PRT-1"]}}}):
            with self.assertRaises(HTTPException) as refused:
                ask(**{"types": ["parts"], **asked})
            self.assertEqual(refused.exception.status_code, 400)

    def test_without_its_database_a_search_is_a_503_at_once(self):
        not_ready(self)
        started = time.monotonic()
        with self.assertRaises(HTTPException) as failed, self.assertLogs("routes.search", logging.ERROR) as logs:
            ask("a private question")
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual((failed.exception.status_code, failed.exception.detail), (503, {"code": "SEARCH_UNAVAILABLE"}))
        self.assertNotIn("private", "".join(logs.output))

    def test_an_account_without_a_key_is_told_so_by_the_mode(self):
        self.index.targets.clear()
        answer = ask("Biscuit")
        self.assertEqual((keys(answer), answer["mode"]), ([("memory", "MEM#04")], "keyword_only"))

    def test_an_answer_by_words_says_that_the_search_by_meaning_failed(self):
        with patch.object(unified_index, "_target", side_effect=ConnectionError("away")):
            answer = ask("Biscuit")
        self.assertEqual((keys(answer), answer["mode"], answer["part_failed"]), ([("memory", "MEM#04")], "keyword_only", True))
        self.assertFalse(ask("Biscuit")["part_failed"])

    def test_a_failure_is_a_500_and_says_nothing_of_the_question(self):
        Index(text=FailingText()).installed(self)
        with self.assertRaises(HTTPException) as failed, self.assertLogs("routes.search", logging.ERROR) as logs:
            ask("a private question")
        self.assertEqual((failed.exception.status_code, failed.exception.detail), (500, "Search failed"))
        self.assertNotIn("private", "".join(logs.output))

    def test_out_of_time_is_a_504_and_never_nothing_found(self):
        release, left = threading.Event(), []
        self.addCleanup(release.set)

        def slow(*args, **kwargs):
            left.append(seconds_left())
            release.wait(5)

        with patch.object(self.index.text, "search", slow), patch("routes.search._SEARCH_SECONDS", 0.2), \
                self.assertRaises(HTTPException) as late:
            asyncio.run(signed_call(search, SearchRequest(customer_id=ME, query="tram")))
        self.assertEqual(late.exception.status_code, 504)
        self.assertLessEqual(left[0], 0.2)

    def test_the_request_waits_off_the_event_loop(self):
        seen = []
        real = unified_index.search
        with patch.object(unified_index, "search", lambda *a, **k: seen.append(threading.current_thread()) or real(*a, **k)):
            ask()
        self.assertIsNot(seen[0], threading.main_thread())


if __name__ == "__main__":
    unittest.main()
