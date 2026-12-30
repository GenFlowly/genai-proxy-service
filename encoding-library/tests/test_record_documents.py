"""The one composition of each kind's document and result (adapters._documents),
held to the strings the proxy and the Lambdas build."""
import unittest

from encoding_library.adapters import _documents as documents
from encoding_library.core.types import WORDS_ONLY, ChunkRef, Hit


def _hit(kind="memory", key="k", **fields):
    return Hit(ChunkRef("CU-1", kind, key, 0), text="chunk", **fields)


class ExchangeTextTest(unittest.TestCase):
    def test_the_two_sides_under_their_labels(self):
        """ConversationIndexingService.exchangeText (genai-proxy-server service/ConversationIndexingService.kt)."""
        self.assertEqual(documents.exchange_text("Hi there", "Hello!"), "User: Hi there\nAssistant: Hello!")
        self.assertEqual(documents.exchange_text("", ""), "User: \nAssistant: ")
        self.assertEqual(documents.exchange_text("a\nb", " c "), "User: a\nb\nAssistant:  c ")

    def test_the_cap_counts_utf16_units(self):
        """String.take(MAX_SIDE_CHARS): 30_000 UTF-16 units a side."""
        self.assertEqual(documents.take_units("a" * 30_001, 30_000), "a" * 30_000)
        self.assertEqual(documents.take_units("é" * 30_001, 30_000), "é" * 30_000)
        self.assertEqual(documents.take_units("\U0001F600" * 3, 4), "\U0001F600" * 2)
        self.assertEqual(documents.take_units("\U0001F600" * 3, 5), "\U0001F600" * 2)
        self.assertEqual(documents.take_units("ab\U0001F600", 3), "ab")
        self.assertEqual(documents.take_units("short", 30_000), "short")
        self.assertEqual(documents.take_units("", 5), "")
        self.assertEqual(documents.utf16_units("a\U0001F600é"), 4)

    def test_trimming_is_the_proxys(self):
        """Kotlin String.trim drops Char.isWhitespace: the space separators and \\t \\n \\u000B \\f \\r
        \\u001C-\\u001F; not \\u0085, which Python's str.strip also drops."""
        self.assertEqual(documents.trimmed(" \t\n\u00a0\u2003x y\u3000\r\x1f"), "x y")
        self.assertEqual(documents.trimmed("\u0085x\u0085"), "\u0085x\u0085")
        self.assertEqual(documents.trimmed(" \n "), "")

    def test_the_shortest_exchange_embedded_has_20_units(self):
        """ConversationIndexingService.MIN_EXCHANGE_CHARS = 20, on the trimmed, uncut sides."""
        self.assertFalse(documents.exchange_embedded("ok", "thanks"))
        self.assertFalse(documents.exchange_embedded(" " * 30, "1234567890123456789"))
        self.assertTrue(documents.exchange_embedded("", "12345678901234567890"))
        self.assertTrue(documents.exchange_embedded("12345678901234567890", ""))


class ItemTextTest(unittest.TestCase):
    def test_an_instructions_header(self):
        """InstructionProcessor.get_text_to_encode (processors/instruction_processor.py)."""
        text = documents.instruction_text
        self.assertEqual(text("Haiku", "Answer in haiku.", "Writing", ["poetry", "short"]),
                         "Haiku\nWriting\npoetry, short\n\nAnswer in haiku.")
        self.assertEqual(text("Haiku", "Answer in haiku.", None, None), "Haiku\n\nAnswer in haiku.")
        self.assertEqual(text(None, "Answer in haiku.", "", []), "Answer in haiku.")
        self.assertEqual(text("", "Answer in haiku.", None, ["one"]), "one\n\nAnswer in haiku.")

    def test_a_part(self):
        """PartProcessor.get_text_to_encode."""
        self.assertEqual(documents.part_text("Tone", "Be brief."), "Tone\n\nBe brief.")
        self.assertEqual(documents.part_text("", "Be brief."), "Be brief.")

    def test_tags_stored_as_a_set_read_in_one_order(self):
        row = {"instructionId": "INS-1", "name": "N", "instructions": "Do it.", "tags": {"b", "a"}, "version": 1}
        self.assertEqual(documents.instruction_doc("CU-1", row).text, "N\na, b\n\nDo it.")

    def test_an_item_without_text_is_not_a_document(self):
        self.assertIsNone(documents.instruction_doc("CU-1", {"instructionId": "INS-1", "name": "N", "instructions": ""}))
        self.assertIsNone(documents.part_doc("CU-1", {"partId": "PRT-1", "name": "N", "text": " \n"}))
        self.assertIsNone(documents.memory_doc("CU-1", {"memoryId": "MEM#1", "text": None}))


class MemoryLabelTest(unittest.TestCase):
    def test_the_category_else_the_kind_of_the_first_placement(self):
        """UnifiedSearchService.enrichMemory: memory.category ?: memory.kind.name.lowercase(), the kind being
        MemoryHistory.ordered(placements).first().kind (Profile first, then projects by id), else the row's
        kind, else EPISODIC (MemoryRepository.itemToMemory)."""
        label = documents.memory_label
        self.assertEqual(label({"category": "travel", "kind": "CORE"}), "travel")
        self.assertEqual(label({"category": "", "kind": "CORE"}), "")
        self.assertEqual(label({"kind": "CORE"}), "core")
        self.assertEqual(label({}), "episodic")
        self.assertEqual(label({"kind": "nonsense"}), "episodic")
        self.assertEqual(label({"kind": "EPISODIC", "placements": {"PRJ-2": "EPISODIC", "PROFILE": "CORE"}}), "core")
        self.assertEqual(label({"kind": "CORE", "placements": {"PRJ-2": "CORE", "PRJ-1": "EPISODIC"}}), "episodic")
        self.assertEqual(label({"kind": "CORE", "placements": {"PRJ-1": "bogus"}}), "core")


class TimeTest(unittest.TestCase):
    def test_instants_as_the_proxy_and_the_engine_write_them(self):
        """java.time.Instant.toString (0, 3, 6 or 9 fraction digits) and the engine's microseconds."""
        ms = documents.epoch_ms
        self.assertEqual(ms("2026-12-20T10:00:05Z"), 1797760805000)
        self.assertEqual(ms("2026-12-20T10:00:05.250Z"), 1797760805250)
        self.assertEqual(ms("2026-12-20T10:00:05.250999Z"), 1797760805250)
        self.assertEqual(ms("2026-12-20T10:00:05.250999999Z"), 1797760805250)
        self.assertEqual(ms("2026-12-20T12:00:05.25+02:00"), 1797760805250)
        self.assertEqual(ms("2026-12-20T10:00:05"), 1797760805000)
        self.assertEqual(ms(1797760805250), 1797760805250)
        for bad in (None, "", "yesterday", "2026-13-40T00:00:00Z", True, []):
            with self.subTest(bad=bad):
                self.assertEqual(ms(bad), 0)

    def test_created_at_is_utc(self):
        iso = documents.iso_utc
        self.assertEqual(iso("2026-12-20T10:00:05.250999999Z"), "2026-12-20T10:00:05.250999999Z")
        self.assertEqual(iso("2026-12-20T12:00:05+02:00"), "2026-12-20T10:00:05.000Z")
        self.assertEqual(iso("2026-12-20T10:00:05.123456"), "2026-12-20T10:00:05.123456Z")
        self.assertEqual(iso(1797760805250), "2026-12-20T10:00:05.250Z")
        self.assertIsNone(iso("not a time"))
        self.assertIsNone(iso(None))

    def test_numbers_from_either_store(self):
        from decimal import Decimal

        self.assertEqual(documents.as_int(Decimal("3")), 3)
        self.assertEqual(documents.as_int("4"), 4)
        self.assertEqual(documents.as_int(5.0), 5)
        self.assertEqual(documents.as_int(5.5, 1), 1)
        self.assertEqual(documents.as_int(True, 1), 1)
        self.assertEqual(documents.as_int("x", 7), 7)
        self.assertIsNone(documents.as_int(None))


class ConversationDocTest(unittest.TestCase):
    CONVERSATION = {"customerId": "CU-1", "conversationId": "C1", "title": "Trip"}

    def _reply(self, **fields):
        return {"conversationId": "C1", "messageId": "M2", "role": "assistant", "text": "Lisbon is warm in May.",
                "previousMessageId": "M1", "createdAt": "2026-12-20T10:00:00Z", **fields}

    def _question(self, **fields):
        return {"conversationId": "C1", "messageId": "M1", "role": "user", "text": "Where to in May?", **fields}

    def test_what_is_not_indexed(self):
        doc = documents.conversation_doc
        self.assertIsNotNone(doc("CU-1", self.CONVERSATION, self._reply(), self._question()))
        for name, conversation, reply in (
                ("no conversation", None, self._reply()),
                ("archived", {**self.CONVERSATION, "archivedAt": "2026-12-21T00:00:00Z"}, self._reply()),
                ("deleted", {**self.CONVERSATION, "is_delete": True}, self._reply()),
                ("a test run", self.CONVERSATION, self._reply(testRun=True)),
                ("a user message", self.CONVERSATION, self._reply(role="user")),
                ("a message of another conversation", self.CONVERSATION, self._reply(conversationId="C2")),
                ("no message", self.CONVERSATION, None)):
            with self.subTest(name):
                self.assertIsNone(doc("CU-1", conversation, reply, self._question()))
        self.assertIsNone(doc("CU-1", self.CONVERSATION, self._reply(text=" "), self._question(text="\n")), "no word")

    def test_a_short_exchange_is_found_by_its_words_only(self):
        short = documents.conversation_doc("CU-1", self.CONVERSATION, self._reply(text="Yes."), self._question(text="Visa?"))
        self.assertEqual((short.text, short.meta[WORDS_ONLY]), ("User: Visa?\nAssistant: Yes.", True))
        whole = documents.conversation_doc("CU-1", self.CONVERSATION, self._reply(), self._question())
        self.assertNotIn(WORDS_ONLY, whole.meta)

    def test_a_question_without_a_reply(self):
        doc = documents.question_doc("CU-1", self.CONVERSATION, self._question(createdAt="2026-12-20T10:00:00Z"))
        self.assertEqual((doc.key, doc.parent, doc.scope, doc.text), ("M1", "C1", "chat", "User: Where to in May?\nAssistant: "))
        self.assertTrue(documents.question_doc("CU-1", self.CONVERSATION, self._question(text="Visa?")).meta[WORDS_ONLY])
        for name, conversation, question in (
                ("no conversation", None, self._question()),
                ("archived", {**self.CONVERSATION, "archivedAt": "2026-12-21T00:00:00Z"}, self._question()),
                ("a reply", self.CONVERSATION, self._reply()),
                ("a test run", self.CONVERSATION, self._question(testRun=True)),
                ("deleted", self.CONVERSATION, self._question(is_delete=True)),
                ("without text", self.CONVERSATION, self._question(text=" ")),
                ("of another conversation", self.CONVERSATION, self._question(conversationId="C2"))):
            with self.subTest(name):
                self.assertIsNone(documents.question_doc("CU-1", conversation, question))

    def test_the_client_is_the_replys_or_web(self):
        """ConversationIndexingService.retryExchange: client = response.client.ifBlank { "web" }."""
        for stored, expected in (("REACT_APP", "REACT_APP"), ("", "web"), (" \n", "web"), (None, "web")):
            with self.subTest(stored=stored):
                doc = documents.conversation_doc("CU-1", self.CONVERSATION, self._reply(client=stored), self._question())
                self.assertEqual((doc.meta["client"], doc.meta["title"]), (expected, ""))

    def test_a_previous_message_of_another_conversation_is_not_its_user_side(self):
        doc = documents.conversation_doc("CU-1", self.CONVERSATION, self._reply(), self._question(conversationId="C9"))
        self.assertEqual(doc.text, "User: \nAssistant: Lisbon is warm in May.")


class ResultTest(unittest.TestCase):
    def test_a_stale_scope_drops_a_conversation_hit(self):
        """UnifiedSearchService.visibleConversation: conversation.space != space is not shown."""
        chat = {"conversationId": "C1", "title": "Trip"}
        build = {**chat, "space": "build"}
        item = documents.conversation_item
        self.assertIsNotNone(item(_hit("conversation", "M2", parent="C1", scope="chat"), chat))
        self.assertIsNotNone(item(_hit("conversation", "M2", parent="C1"), build))
        self.assertIsNone(item(_hit("conversation", "M2", parent="C1", scope="chat"), build))
        self.assertIsNone(item(_hit("conversation", "M2", parent="C1", scope="build"), chat))

    def test_the_parent_of_a_hit_is_its_own_or_its_metas(self):
        self.assertEqual(documents.conversation_parent(_hit("conversation", "M2", parent="C1")), "C1")
        self.assertEqual(documents.conversation_parent(_hit("conversation", "M2", meta={"conversationId": "C3"})), "C3")
        self.assertIsNone(documents.conversation_parent(_hit("conversation", "M2")))

    def test_the_indexs_own_fields_are_not_in_a_result(self):
        """SearchResultItem (models/api/SearchModels.kt) has a title and neither a client nor a category."""
        carried = {"title": "As indexed", "client": "web", "category": "Old", "sourceRef": "7"}
        row = {"title": "Now", "name": "Now", "text": "Now", "category": "New", "version": 3, "conversationId": "C1"}
        for kind, item, ids in (
                ("conversation", documents.conversation_item, {"conversationId": "C1", "messageId": "k"}),
                ("memory", documents.memory_item, {"memoryId": "k"}),
                ("instruction", documents.instruction_item, {"instructionId": "k", "version": 3}),
                ("part", documents.part_item, {"partId": "k", "version": 3})):
            with self.subTest(kind=kind):
                shown = item(_hit(kind, parent="C1", meta=carried), row)
                self.assertEqual((shown.title, shown.meta), ("Now", {"sourceRef": "7", **ids}))

    def test_a_kind_without_a_row_keeps_the_title_it_was_indexed_with(self):
        """UnifiedSearchService.search: any other type is toResult(hit, title = hit.title), none when blank; the
        Mac's imported notes keep theirs in the document's meta (hosts/mac/routes/search.py _agent_doc)."""
        item = documents.passthrough_item
        email = item(_hit("email", "E1", meta={"title": "Re: tickets", "client": "gmail"}))
        self.assertEqual((email.title, email.meta), ("Re: tickets", {"title": "Re: tickets", "client": "gmail"}))
        self.assertIsNone(item(_hit("email", "E1", meta={"title": " "})).title)
        self.assertIsNone(item(_hit("email", "E1")).title)

    def test_the_hits_time_else_the_rows(self):
        row = {"memoryId": "MEM#1", "text": "t", "createdAt": "2026-12-01T00:00:00Z"}
        self.assertEqual(documents.memory_item(_hit("memory", "MEM#1"), row).created_at, "2026-12-01T00:00:00Z")
        self.assertEqual(documents.memory_item(_hit("memory", "MEM#1", created_at="2026-12-02T00:00:00Z"), row).created_at,
                         "2026-12-02T00:00:00Z")


if __name__ == "__main__":
    unittest.main()
