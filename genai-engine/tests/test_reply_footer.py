"""
Unit tests for the record of a replayed past reply (graph.reply_footer) and
where the answering step puts it.

Run with `python -m unittest tests.test_reply_footer`.

Pinned here:

  * the record is built from the stored parts alone and is the same text for
    the same parts, so the replayed turn (and the prompt cache over it) stays
    byte-stable
  * it names each cited source by number (title and url; a source without a
    page by its title and kind), the files the reply produced and the lookups
    it ran with their queries; the plan and scratch-file calls stay out
  * it stays within its budget (about 200 tokens) however many sources the
    reply cited
  * it leads the user turn after the reply (the current message when the
    reply is the last history turn), after any recalled memories, and never
    ends the reply itself: a model shown its own turn ending with the block
    copies it (UA-664); the last history turn keeps its cache marker
"""
import unittest

from langchain_core.messages import AIMessage, HumanMessage

from graph.nodes.llm_node import strip_app_notes
from graph.reply_footer import render_reply_footer, with_reply_record
from models import ConversationMessage
from tests.test_prompt_caching import _markers, _messages, _split_memories, _state, _text

_TURN = {
    "role": "assistant",
    "content": "May is best [1], as planned [2]. Pack light [3].",
    "sources": [
        {"index": 1, "title": "Lisbon in spring", "url": "https://visit.example/lisbon", "origin": "web"},
        {"index": 2, "title": "Trip plan", "url": "", "origin": "knowledge"},
        {"index": 3, "title": "Steves, Portugal, 2019", "url": "", "origin": "training"},
    ],
    "file_names": ["itinerary.pdf"],
    "tools_run": [
        {"name": "write_todos"},
        {"name": "web_search", "query": "lisbon weather may"},
        {"name": "search_knowledge_base", "query": "trip plan"},
        {"name": "web_search", "query": "lisbon weather may"},
        {"name": "fs_write"},
        {"name": "generate_pdf"},
    ],
}


class RenderTests(unittest.TestCase):
    def test_names_sources_files_and_tools(self):
        self.assertEqual(render_reply_footer(_TURN), "\n".join([
            "<reply_record>",
            "(Added by the app, not written by the user: what the previous reply cited, made and ran.)",
            "Sources cited:",
            "[1] Lisbon in spring — visit.example/lisbon",
            "[2] Trip plan (knowledge base)",
            "[3] Steves, Portugal, 2019 (own knowledge)",
            "Files produced: itinerary.pdf",
            'Tools run: web_search "lisbon weather may", search_knowledge_base "trip plan", generate_pdf',
            "</reply_record>",
        ]))

    def test_same_parts_same_text(self):
        self.assertEqual(render_reply_footer(dict(_TURN)), render_reply_footer(dict(_TURN)))

    def test_a_turn_that_cited_made_and_ran_nothing_has_no_record(self):
        self.assertEqual(render_reply_footer({"role": "assistant", "content": "hi"}), "")
        self.assertEqual(render_reply_footer({"tools_run": [{"name": "write_todos"}, {"name": "fs_read"}]}), "")
        self.assertEqual(with_reply_record("hi", ""), "hi")

    def test_an_untitled_knowledge_source_is_named_by_its_kind(self):
        footer = render_reply_footer({"sources": [{"index": 4, "title": "", "url": "", "origin": "knowledge"}]})
        self.assertIn("[4] (knowledge base)", footer)

    def test_many_sources_stay_within_the_budget(self):
        sources = [
            {"index": n, "title": f"A rather long article title about topic number {n} " * 3,
             "url": f"https://news.example.com/2026/12/21/a-long-path-for-article-{n}?ref=feed&utm=x" * 2,
             "origin": "web"}
            for n in range(1, 41)
        ]
        tools = [{"name": "web_search", "query": f"query number {n} with several words in it"} for n in range(20)]
        footer = render_reply_footer({
            "sources": sources, "tools_run": tools,
            "file_names": [f"report-{n}-with-a-long-file-name.pdf" for n in range(10)],
        })

        self.assertLessEqual(len(footer), 800)
        # ~4 characters a token for titles with short urls.
        self.assertLessEqual(len(footer) / 4, 200)
        self.assertIn("[1] ", footer)
        self.assertIn("[3] ", footer)
        self.assertRegex(footer, r"\(\+\d+ more\)")
        self.assertTrue(footer.endswith("</reply_record>"))
        self.assertIn("Tools run: ", footer)
        self.assertIn("Files produced: ", footer)

    def test_the_record_leads_the_next_user_turn(self):
        led = with_reply_record("what did source 2 say?", render_reply_footer(_TURN))
        self.assertTrue(led.startswith("<reply_record>\n"))
        self.assertTrue(led.endswith("</reply_record>\n\nwhat did source 2 say?"))
        self.assertEqual(with_reply_record("", render_reply_footer(_TURN)), render_reply_footer(_TURN))

    def test_the_recorded_prompt_is_the_persons_text_alone(self):
        led = with_reply_record("what did source 2 say?", render_reply_footer(_TURN))
        self.assertEqual(strip_app_notes(led), ("what did source 2 say?", False))

    def test_the_request_model_keeps_the_parts(self):
        dumped = ConversationMessage(**_TURN).model_dump()
        self.assertEqual(render_reply_footer(dumped), render_reply_footer(_TURN))
        self.assertEqual(ConversationMessage(role="user", content="hi").model_dump()["sources"], [])


class ReplayTests(unittest.IsolatedAsyncioTestCase):
    _HISTORY = [
        {"role": "user", "content": "when should I go to Lisbon?"},
        _TURN,
        {"role": "user", "content": "what did source 2 say?", "sources": _TURN["sources"]},
        {"role": "assistant", "content": "It said May.", "sources": [], "file_names": [], "tools_run": []},
        {"role": "user", "content": "thanks"},
    ]

    async def test_the_record_leads_the_user_turn_after_the_reply_never_the_reply(self):
        messages = await _messages("RESPONSE_GENERATOR", _state(conversation_history=self._HISTORY))

        replies = [m for m in messages if isinstance(m, AIMessage)]
        self.assertEqual([_text(m) for m in replies], [_TURN["content"], "It said May."])
        humans = [m for m in messages if isinstance(m, HumanMessage)]
        self.assertEqual(_text(humans[0]), "when should I go to Lisbon?")
        self.assertEqual(_text(humans[1]), with_reply_record("what did source 2 say?", render_reply_footer(_TURN)))
        self.assertIn("[2] Trip plan (knowledge base)", _text(humans[1]))
        # The history's last turn is the current message; the second reply
        # recorded nothing, so it carries nothing extra.
        self.assertEqual(_text(humans[2]), "what should I build next?")

    async def test_the_last_replys_record_leads_the_current_message_after_the_recalled_memories(self):
        history = [{"role": "user", "content": "when should I go?"}, _TURN, {"role": "user", "content": "ok"}]
        messages = await _messages(
            "RESPONSE_GENERATOR", _split_memories(conversation_history=history, original_query="and source 3?"),
        )
        current = _text(messages[-1])
        self.assertTrue(current.startswith("<recalled_memories>\n"))
        self.assertIn("</recalled_memories>\n\n<reply_record>\n", current)
        self.assertTrue(current.endswith("</reply_record>\n\nand source 3?"))
        self.assertEqual(strip_app_notes(current), ("and source 3?", True))

    async def test_the_replayed_turn_is_the_same_on_every_request(self):
        first = await _messages("RESPONSE_GENERATOR", _state(conversation_history=self._HISTORY))
        second = await _messages("RESPONSE_GENERATOR", _state(conversation_history=[dict(t) for t in self._HISTORY]))
        self.assertEqual([_text(m) for m in first[1:-1]], [_text(m) for m in second[1:-1]])

    async def test_the_last_history_turn_keeps_its_cache_marker_with_the_record(self):
        history = [{"role": "user", "content": "when should I go?"}, _TURN, {"role": "user", "content": "ok"}]
        messages = await _messages(
            "RESPONSE_GENERATOR", _state(llm_provider="anthropic", conversation_history=history),
        )
        reply = next(m for m in messages if isinstance(m, AIMessage))
        self.assertEqual(_markers(reply), 1)
        self.assertEqual(_text(reply), _TURN["content"])
        self.assertTrue(_text(messages[-1]).startswith("<reply_record>\n"))


if __name__ == "__main__":
    unittest.main()
