"""POST /search from the unified index: the same answer to the proxy as today's
collections give, beside them and against them (tests/search_fixture.py)."""
import asyncio
import json
import logging
import threading
import unittest
from unittest.mock import patch

from encoding_library.core import RagConfig
from encoding_library.core.net.time_limit import seconds_left
from fastapi import HTTPException
from ports.cloud import rag as unified_index
from routes.search import SearchRequest, search
from tests import search_fixture
from tests.search_fixture import DIMS, ME, MINE, SHARED, THEIRS, THEM, TODAY, ask_today, hash_vector, words_of
from tests.service_auth_support import signed_call
from tests.unified_index import FailingText, Index, Vendor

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


class TodayTest(unittest.TestCase):
    def test_with_the_switch_off_every_answer_is_the_recorded_one(self):
        self.assertEqual(search_fixture.answers_today(), json.loads(TODAY.read_text()))


class AgainstTodayTest(unittest.TestCase):
    """What today's search finds for a reason, a word of the question, the
    index finds too; what it leaves out is said here."""

    TEXTS = {(search_fixture.wire_type(kind), parent or key): text for kind, key, parent, _, text in reversed(MINE + THEIRS)}

    def setUp(self):
        self.today = json.loads(TODAY.read_text())
        self.index = fixture_index().installed(self, answers="search")

    def both(self, how):
        """(question, what was found today, what is found now): items of the account's own and shared ones."""
        for query, today in self.today[how].items():
            now = keys(ask(query, types=["conversation", "memory"], top_n=20))
            for data_type in SHARED:
                now += keys(ask(query, types=[data_type], allowed_keys=SHARED, allowed_from=FROM, top_n=20))
            yield query, today, set(now)

    def test_by_words_both_find_the_same(self):
        for query, today, now in self.both("by_words"):
            self.assertEqual({(data_type, key) for data_type, key, _, _ in today}, now, query)
        self.assertEqual(self.index.vendor.asked, [])

    def test_with_a_key_only_what_is_under_the_floor_and_lacks_a_word_is_lost(self):
        self.index.key_for(ME)
        for query, today, now in self.both("with_key"):
            for data_type, key, _, cosine in today:
                if (data_type, key) in now:
                    continue
                self.assertLess(cosine, 0.6, (query, key))
                self.assertFalse(words_of(query) <= words_of(self.TEXTS[data_type, key]), (query, key))

    def test_nothing_of_another_customer_but_what_they_shared(self):
        self.index.key_for(ME)
        for query, _, now in self.both("with_key"):
            self.assertEqual({key for _, key in now} & {"CON-91", "MEM#91", "INS-92"}, set(), query)


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.index = fixture_index().installed(self, answers="search")
        self.index.key_for(ME)

    def test_a_result_has_the_shape_the_proxy_reads(self):
        answer = ask("lower my blood pressure")
        first = answer["results"][0]
        self.assertEqual((answer["mode"], first["type"], first["key"], first["match"], first["score"], first["matched_chunks"]),
                         ("hybrid", "conversation", "CON-1", "keyword", None, 1))
        self.assertEqual(set(first), set(ask_today_shape()))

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
        listed = {"allowed_keys": {"instructions": ["INS-91"]}, "allowed_from": {"instructions": {THEM: ["INS-91"]}}}
        self.assertEqual(keys(ask(types=["instructions"], **listed)), [("instructions", "INS-91")])
        self.assertEqual({key for _, key in keys(ask(types=["instructions"], allowed_keys=SHARED, allowed_from=FROM))},
                         {"INS-1", "INS-91"})

    def test_a_key_is_found_only_when_both_lists_have_it_and_in_its_holders_partition(self):
        for allowed, held in ((["INS-91"], {THEM: ["INS-91", "INS-92"]}), (["INS-91", "INS-92"], {THEM: ["INS-91"]})):
            answer = ask(types=["instructions"], allowed_keys={"instructions": allowed}, allowed_from={"instructions": held})
            self.assertEqual(keys(answer), [("instructions", "INS-91")])
        for held in ({ME: ["INS-91"]}, {"": ["INS-91"]}, {}, {THEM: [""]}):
            answer = ask(types=["instructions"], allowed_keys={"instructions": ["INS-91", ""]}, allowed_from={"instructions": held})
            self.assertEqual(keys(answer), [], held)

    def test_an_empty_allow_list_is_nothing_and_embeds_nothing(self):
        for listed in ({"parts": []}, {"parts": [""]}):
            self.assertEqual(ask(types=["parts"], allowed_keys=listed, allowed_from={"parts": {ME: ["PRT-1"]}}), {"results": []})
        self.assertEqual(self.index.vendor.asked, [])

    def test_a_proxy_that_does_not_say_who_holds_the_items_is_answered_from_the_collections(self):
        for asked in ({"types": ["instructions"], "allowed_keys": SHARED},
                      {"types": ["instructions"], "allowed_keys": SHARED, "allowed_from": {"parts": {ME: ["PRT-1"]}}},
                      {"types": ["instructions", "memory"], "allowed_keys": SHARED, "allowed_from": FROM}):
            answer = ask_today("review the diff", **asked)
            self.assertIn(("instructions", "INS-91"), {(r["type"], r["key"]) for r in answer})
        self.assertEqual(self.index.vendor.asked, [])

    def test_an_unknown_type_is_refused_and_one_without_an_index_finds_nothing(self):
        with self.assertRaises(HTTPException) as refused:
            ask(types=["memory", "secrets"])
        self.assertEqual((refused.exception.status_code, refused.exception.detail["code"]), (400, "INVALID_BODY"))
        self.assertEqual(ask(types=["notes", "email"]), {"results": []})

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
        Index(text=FailingText()).installed(self, answers="search")
        with self.assertRaises(HTTPException) as failed, self.assertLogs("routes.unified_search", logging.ERROR) as logs:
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


def ask_today_shape() -> dict:
    with patch.dict("os.environ", {unified_index.ANSWERS: ""}):
        return ask_today("blood pressure")[0]


class BesideTodayTest(unittest.TestCase):
    """The comparison, through the route."""

    def test_the_answer_is_todays_and_the_vectors_are_its_own(self):
        seen = []
        index = fixture_index(RagConfig(floors={"search": 0.2})).installed(self, compares="search")
        with patch.object(unified_index, "count", lambda name, value=1, **labels: seen.append((name, value, labels))):
            answer = ask_today("review the diff", top_n=10, allowed_keys=SHARED)
            self.assertEqual([[r["type"], r["key"]] for r in answer],
                             [r[:2] for r in json.loads(TODAY.read_text())["with_key"]["review the diff"]])
            self.assertIsNone(unified_index._comparing)
            ask_today("review the diff", types=["instructions"], allowed_keys=SHARED, allowed_from=FROM)
            unified_index._comparing.pool.shutdown(wait=True)
        self.assertEqual({labels["result"]: value for name, value, labels in seen if name == "rag_compare_hits_total"},
                         {"kept": 2, "below_floor": 3})
        self.assertEqual([labels for name, _, labels in seen if name == "rag_compare_total"],
                         [{"policy": "search", "result": "ok", "code": ""}])
        self.assertEqual(index.vendor.asked, [])


if __name__ == "__main__":
    unittest.main()
