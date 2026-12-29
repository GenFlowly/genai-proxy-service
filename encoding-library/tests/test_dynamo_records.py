"""DynamoRecords against DynamoDB Local: the documents are the ones the proxy
and the Lambdas build today, results are kept and dropped as the proxy's
search does, and a customer never reads another's row."""
import unittest
import uuid

import records_fixtures as fx
from encoding_library.adapters.dynamo_records import (
    BATCH_GET_KEYS, CODE_BATCH_INCOMPLETE, CODE_PARENT_UNKNOWN, DynamoRecords, DynamoTables, ParentUnknown,
    RecordsUnavailable, plain_item,
)
from encoding_library.core import metrics
from encoding_library.core.types import Doc

KINDS = ("conversation", "memory", "instruction", "part")


def _id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


class Recording:
    """A DynamoDB client that keeps every request it forwards."""

    def __init__(self, client):
        self._client = client
        self.calls: list[tuple[str, dict]] = []

    def __getattr__(self, name):
        target = getattr(self._client, name)

        def call(**request):
            self.calls.append((name, request))
            return target(**request)

        return call


class Unfiltered:
    """A DynamoDB client whose queries leave the filter out."""

    def __init__(self, client):
        self._client = client

    def __getattr__(self, name):
        return getattr(self._client, name)

    def query(self, **request):
        if request.pop("FilterExpression", None):
            request["ExpressionAttributeNames"].pop("#creator")
            request["ExpressionAttributeValues"].pop(":partition")
        return self._client.query(**request)


@unittest.skipUnless(fx.dynamo_endpoint(), fx.SKIP_REASON)
class _Cloud(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cloud = fx.DynamoSandbox()
        cls.addClassCleanup(cls.cloud.close)

    def setUp(self):
        self.me, self.other = fx.new_customer(), fx.new_customer()
        self.records = self.cloud.records()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def exchange(self, user_text, assistant_text, *, customer=None, user_updated=fx.UPDATED, **conversation):
        customer = customer or self.me
        conversation_id, question, reply = _id("C"), _id("M"), _id("M")
        self.cloud.put("conversation", fx.conversation_row(customer, conversation_id, **conversation))
        if user_text is not None:
            self.cloud.put("message", fx.message_row(customer, conversation_id, question, "user", user_text,
                                                     updated=user_updated))
        self.cloud.put("message", fx.message_row(customer, conversation_id, reply, "assistant", assistant_text,
                                                 previous=question if user_text is not None else ""))
        return conversation_id, question, reply

    def one_of_each(self, customer):
        """An item of every kind for the customer: kind -> (key, parent)."""
        conversation_id, _, reply = self.exchange("What is the capital of Portugal?", "Lisbon, on the Tagus.",
                                                  customer=customer)
        memory, instruction, part = f"MEM#{uuid.uuid4()}", _id("INS"), _id("PRT")
        self.cloud.put("memory", fx.memory_row(customer, memory, "Prefers the train to the plane"))
        self.cloud.put("instruction", fx.instruction_row(customer, instruction, 1, "Pirate", "Speak like a pirate."))
        self.cloud.put("part", fx.part_row(customer, part, 1, "Tone", "Be warm and brief."))
        return {"conversation": (reply, conversation_id), "memory": (memory, None),
                "instruction": (instruction, None), "part": (part, None)}


class ConversationTest(_Cloud):
    def test_whether_a_conversation_is_there_is_asked_once_however_long_it_is(self):
        there, _, _ = self.exchange("Which kettle?", "The copper one, for its spout.")
        archived, _, _ = self.exchange("Which kettle?", "The copper one.", archived_at="2026-12-21T00:00:00Z")
        client = Recording(self.cloud.client)
        records = self.cloud.records(client=client)
        self.assertTrue(records.has_conversation(self.me, there))
        self.assertEqual(["get_item"], [name for name, _ in client.calls])
        for customer, conversation in ((self.me, archived), (self.me, _id("C")), (self.other, there), (self.me, ""), ("", there)):
            self.assertFalse(records.has_conversation(customer, conversation))

    def test_an_exchange_reads_as_the_proxy_builds_it(self):
        """ConversationIndexingService.exchangeText (genai-proxy-server service/ConversationIndexingService.kt):
        "User: ${userText.take(MAX_SIDE_CHARS)}\\nAssistant: ${assistantText.take(MAX_SIDE_CHARS)}"; retryExchange
        reads the user's side through the reply's previousMessageId and sends the reply's createdAt."""
        conversation, _, reply = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.")
        doc = self.records.load(self.me, "conversation", reply, parent=conversation)
        self.assertEqual(doc, Doc(
            partition=self.me, kind="conversation", key=reply,
            text="User: Where should we go in May?\nAssistant: Lisbon is warm and quiet in May.",
            version=fx.UPDATED_MS, created_at=fx.CREATED, scope="chat", parent=conversation,
            meta={"conversationId": conversation, "messageId": reply, "title": "", "client": "react-app"}))
        self.assertTrue(self.records.exists(self.me, "conversation", reply, parent=conversation))
        self.assertTrue(self.records.exists(self.me, "conversation", reply, fx.UPDATED_MS, parent=conversation))
        self.assertFalse(self.records.exists(self.me, "conversation", reply, fx.UPDATED_MS - 1, parent=conversation))

    def test_each_side_is_cut_at_30000_utf16_units(self):
        """ConversationIndexingService.MAX_SIDE_CHARS = 30_000, applied by String.take, which counts UTF-16
        units: an emoji is two."""
        conversation, _, reply = self.exchange("a" * 30_005, "\U0001F600" * 15_001 + "z")
        doc = self.records.load(self.me, "conversation", reply, parent=conversation)
        self.assertEqual(doc.text, "User: " + "a" * 30_000 + "\nAssistant: " + "\U0001F600" * 15_000)

    def test_a_character_the_cap_would_halve_is_left_out(self):
        conversation, _, reply = self.exchange("x" + "\U0001F600" * 15_000, "A reply long enough to be indexed.")
        doc = self.records.load(self.me, "conversation", reply, parent=conversation)
        self.assertEqual(doc.text, "User: x" + "\U0001F600" * 14_999 + "\nAssistant: A reply long enough to be indexed.")

    def test_an_exchange_under_20_characters_is_not_a_document(self):
        """ConversationIndexingService.indexExchangeAsync: skipped when
        userText.trim().length + assistantText.trim().length < MIN_EXCHANGE_CHARS (20)."""
        for user, assistant, indexed in (("ok", "thanks", False), ("1234567890", "123456789", False),
                                         ("1234567890", "1234567890", True),
                                         ("  ok \n", "\t thanks, noted!!  ", False),
                                         ("\U0001F600" * 5, "\U0001F600" * 5, True)):
            with self.subTest(user=user, assistant=assistant):
                conversation, _, reply = self.exchange(user, assistant)
                doc = self.records.load(self.me, "conversation", reply, parent=conversation)
                self.assertEqual(doc is not None, indexed)
                self.assertEqual(self.records.exists(self.me, "conversation", reply, parent=conversation), indexed)
                if indexed:
                    self.assertEqual(doc.text, f"User: {user}\nAssistant: {assistant}")

    def test_only_an_assistants_reply_keys_an_exchange(self):
        conversation, question, _ = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.")
        self.assertIsNone(self.records.load(self.me, "conversation", question, parent=conversation))

    def test_a_reply_that_answers_nothing_has_an_empty_user_side(self):
        """ConversationIndexingService.retryExchange: the user text is "" without a previousMessageId."""
        conversation, _, reply = self.exchange(None, "A reply that stands on its own, long enough.")
        doc = self.records.load(self.me, "conversation", reply, parent=conversation)
        self.assertEqual(doc.text, "User: \nAssistant: A reply that stands on its own, long enough.")

    def test_an_archived_or_missing_conversation_has_no_documents(self):
        archived, _, reply = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.",
                                           archived_at="2026-12-21T00:00:00Z")
        self.assertIsNone(self.records.load(self.me, "conversation", reply, parent=archived))
        self.assertFalse(self.records.exists(self.me, "conversation", reply, parent=archived))
        live, _, reply = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.")
        self.cloud.delete("conversation", {"customerId": self.me, "conversationId": live})
        self.assertIsNone(self.records.load(self.me, "conversation", reply, parent=live))

    def test_a_deleted_reply_is_gone(self):
        conversation, _, reply = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.")
        self.cloud.delete("message", {"conversationId": conversation, "messageId": reply})
        self.assertIsNone(self.records.load(self.me, "conversation", reply, parent=conversation))

    def test_the_scope_is_the_conversations_space(self):
        """Space.ofStored (models/Space.kt): only a build row carries `space`; every other row is chat."""
        conversation, _, reply = self.exchange("Refactor the parser please", "Done: the parser is split in two.",
                                               space="build")
        self.assertEqual(self.records.load(self.me, "conversation", reply, parent=conversation).scope, "build")

    def test_the_version_is_the_later_change_of_the_two_messages(self):
        conversation, _, reply = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.",
                                               user_updated="2026-12-20T10:00:09Z")
        self.assertEqual(self.records.load(self.me, "conversation", reply, parent=conversation).version,
                         fx.UPDATED_MS + 3750)

    def test_the_conversation_id_comes_with_the_call_or_from_the_locator(self):
        conversation, _, reply = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.")
        with self.assertRaises(ParentUnknown) as raised:
            self.records.load(self.me, "conversation", reply)
        self.assertEqual(str(raised.exception), CODE_PARENT_UNKNOWN)
        with self.assertRaises(ParentUnknown):
            self.records.exists(self.me, "conversation", reply)
        asked = []

        def locate(partition, kind, key):
            asked.append((partition, kind, key))
            return conversation if key == reply else None

        located = self.cloud.records(locate=locate)
        self.assertEqual(located.load(self.me, "conversation", reply).parent, conversation)
        self.assertTrue(located.exists(self.me, "conversation", reply))
        self.assertIsNone(located.load(self.me, "conversation", "M-unknown"))
        self.assertEqual(asked[0], (self.me, "conversation", reply))
        self.assertIsNone(self.records.load(self.me, "conversation", reply, parent="C-another"))


class MemoryTest(_Cloud):
    def test_a_memory_is_its_text(self):
        """MemoryVectorService.embed (service/MemoryVectorService.kt): memoryKey = memory.memoryId,
        memoryValue = memory.text, createdAt = memory.createdAt; the row is MemoryRepository.createMemory's."""
        memory_id = f"MEM#{uuid.uuid4()}"
        self.cloud.put("memory", fx.memory_row(self.me, memory_id, "Prefers window seats on long flights", kind="CORE",
                                               category="travel", version=3))
        self.assertEqual(self.records.load(self.me, "memory", memory_id), Doc(
            partition=self.me, kind="memory", key=memory_id, text="Prefers window seats on long flights", version=3,
            created_at=fx.CREATED, meta={"memoryId": memory_id, "title": "[memory] travel", "client": "memory"}))
        self.assertTrue(self.records.exists(self.me, "memory", memory_id, 3))
        self.assertFalse(self.records.exists(self.me, "memory", memory_id, 2))

    def test_a_row_from_before_versions_is_version_1(self):
        """MemoryRepository.itemToMemory: version = item[VERSION] ?: 1."""
        memory_id = f"MEM#{uuid.uuid4()}"
        row = fx.memory_row(self.me, memory_id, "Lives in Lisbon")
        for attribute in ("version", "rev", "history", "placements"):
            del row[attribute]
        self.cloud.put("memory", row)
        self.assertEqual(self.records.load(self.me, "memory", memory_id).version, 1)

    def test_the_tables_bookkeeping_rows_are_not_memories(self):
        """DynamoDBConstants: only "MEM#" sort keys are memories; META#, MEMCHG#, MEMUSE#, MEMRUN# and MEMOP# rows
        share the table."""
        for key in ("META#CONV#C1", "META#PENDING#C1", "MEMCHG#1#2026#a", "MEMUSE#1#2026#M1", "MEMRUN#r1", "MEMOP#1#a"):
            with self.subTest(key=key):
                self.cloud.put("memory", {"customerId": self.me, "memoryId": key, "text": "not a memory at all",
                                          "createdAt": fx.CREATED, "updatedAt": fx.UPDATED})
                self.assertIsNone(self.records.load(self.me, "memory", key))
                self.assertFalse(self.records.exists(self.me, "memory", key))
                self.assertEqual(self.records.hydrate([self.me], [fx.hit(self.me, "memory", key)]), [])
        self.assertEqual(list(self.records.iter_keys(self.me, "memory")), [])

    def test_a_forgotten_or_blank_memory_is_gone(self):
        memory_id, blank = f"MEM#{uuid.uuid4()}", f"MEM#{uuid.uuid4()}"
        self.cloud.put("memory", fx.memory_row(self.me, blank, "   "))
        self.assertIsNone(self.records.load(self.me, "memory", memory_id))
        self.assertIsNone(self.records.load(self.me, "memory", blank))


class InstructionTest(_Cloud):
    def test_the_latest_version_under_its_name_category_and_tags(self):
        """InstructionProcessor.get_text_to_encode (encoding-library processors/instruction_processor.py): the
        name, the category and ", ".join(tags), one per line, a blank line, then the instructions. The row is
        the highest version's (InstructionRepository.getLatestInstructionVersion)."""
        instruction = _id("INS")
        self.cloud.put("instruction", fx.instruction_row(self.me, instruction, 1, "Old", "Speak like a pirate."))
        self.cloud.put("instruction", fx.instruction_row(self.me, instruction, 2, "Haiku", "Answer in haiku.",
                                                         category="Writing", tags=["poetry", "short"],
                                                         created="2026-12-21T09:00:00Z"))
        self.assertEqual(self.records.load(self.me, "instruction", instruction), Doc(
            partition=self.me, kind="instruction", key=instruction,
            text="Haiku\nWriting\npoetry, short\n\nAnswer in haiku.", version=2, created_at="2026-12-21T09:00:00Z",
            meta={"instructionId": instruction, "title": "Haiku", "client": "instruction", "category": "Writing"}))
        self.assertTrue(self.records.exists(self.me, "instruction", instruction, 2))
        self.assertFalse(self.records.exists(self.me, "instruction", instruction, 1))

    def test_the_header_holds_only_what_the_instruction_has(self):
        for name, category, tags, expected in (
                ("Pirate", None, None, "Pirate\n\nSpeak like a pirate."),
                ("", None, None, "Speak like a pirate."),
                ("", "Fun", ["sea"], "Fun\nsea\n\nSpeak like a pirate."),
                ("Pirate", "Fun", None, "Pirate\nFun\n\nSpeak like a pirate.")):
            with self.subTest(expected=expected):
                instruction = _id("INS")
                self.cloud.put("instruction", fx.instruction_row(self.me, instruction, 1, name, "Speak like a pirate.",
                                                                 category=category, tags=tags))
                self.assertEqual(self.records.load(self.me, "instruction", instruction).text, expected)

    def test_only_its_creator_indexes_an_instruction(self):
        """InstructionService.createInstruction: an instruction is indexed once, under its creator."""
        system, shared = _id("INS"), _id("INS")
        self.cloud.put("instruction", fx.instruction_row("System", system, 1, "Default", "Be helpful."))
        self.cloud.put("instruction", fx.instruction_row(self.other, shared, 4, "Theirs", "Shared with me."))
        self.assertIsNone(self.records.load(self.me, "instruction", system))
        self.assertIsNone(self.records.load(self.me, "instruction", shared))
        self.assertIsNotNone(self.records.load(self.other, "instruction", shared))
        self.assertIsNone(self.records.load(self.me, "instruction", _id("INS")))


class PartTest(_Cloud):
    def test_the_latest_version_under_its_name(self):
        """PartProcessor.get_text_to_encode (encoding-library processors/part_processor.py):
        f"{part.name}\\n\\n{part.text}" if part.name else part.text."""
        part, unnamed = _id("PRT"), _id("PRT")
        self.cloud.put("part", fx.part_row(self.me, part, 1, "Tone", "Be formal."))
        self.cloud.put("part", fx.part_row(self.me, part, 2, "Tone", "Be warm and brief."))
        self.cloud.put("part", fx.part_row(self.me, unnamed, 1, "", "Cite your sources."))
        self.assertEqual(self.records.load(self.me, "part", part), Doc(
            partition=self.me, kind="part", key=part, text="Tone\n\nBe warm and brief.", version=2,
            created_at=fx.CREATED, meta={"partId": part, "title": "Tone", "client": "part"}))
        self.assertEqual(self.records.load(self.me, "part", unnamed).text, "Cite your sources.")
        self.assertIsNone(self.records.load(self.other, "part", part))


class HydrateTest(_Cloud):
    def test_conversation_hits_as_the_proxys_search_shows_them(self):
        """UnifiedSearchService.visibleConversation and enrichConversation (service/UnifiedSearchService.kt): a
        hit is dropped when the conversation is not this customer's, is of the other space, or is archived; a
        kept one takes the conversation's current title (none when blank)."""
        titled, _, r1 = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.", title="Trip")
        blank, _, r2 = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.", title="  ")
        untitled, _, r3 = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.", title=None)
        archived, _, r4 = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.",
                                        archived_at="2026-12-21T00:00:00Z")
        build, _, r5 = self.exchange("Refactor the parser please", "Done: the parser is split in two.", space="build")
        theirs, _, r6 = self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.",
                                      customer=self.other)
        hits = [fx.hit(self.me, "conversation", r1, parent=titled, scope="chat", text="Lisbon is warm"),
                fx.hit(self.me, "conversation", r4, parent=archived, scope="chat"),
                fx.hit(self.me, "conversation", r2, parent=blank, scope="chat"),
                fx.hit(self.me, "conversation", r5, parent=build, scope="chat"),
                fx.hit(self.me, "conversation", r6, parent=theirs, scope="chat"),
                fx.hit(self.me, "conversation", "M-gone", parent="C-gone", scope="chat"),
                fx.hit(self.me, "conversation", "M-orphan"),
                fx.hit(self.me, "conversation", r3, parent=untitled, scope="chat"),
                fx.hit(self.me, "conversation", r5, parent=build, scope="build")]
        items = self.records.hydrate([self.me], hits)
        self.assertEqual([(i.key, i.title) for i in items], [(r1, "Trip"), (r2, None), (r3, None), (r5, "Trip")])
        first = items[0]
        self.assertEqual((first.partition, first.kind, first.snippet, first.score, first.match, first.created_at),
                         (self.me, "conversation", "Lisbon is warm", 0.82, "semantic", fx.CREATED))
        self.assertEqual(first.meta, {"conversationId": titled, "messageId": r1})

    def test_memory_hits_as_the_proxys_search_shows_them(self):
        """UnifiedSearchService.enrichMemory: the title is the memory's current text, the snippet
        memory.category ?: memory.kind.name.lowercase(); a forgotten memory's hit is dropped."""
        travel, core, project = (f"MEM#{uuid.uuid4()}" for _ in range(3))
        self.cloud.put("memory", fx.memory_row(self.me, travel, "Prefers window seats", category="travel"))
        self.cloud.put("memory", fx.memory_row(self.me, core, "Is a vegetarian", kind="CORE"))
        self.cloud.put("memory", fx.memory_row(self.me, project, "Ships on Fridays", kind="EPISODIC",
                                               placements={"PRJ-b": "CORE", "PRJ-a": "EPISODIC"}))
        hits = [fx.hit(self.me, "memory", core, text="an older wording"), fx.hit(self.me, "memory", f"MEM#{uuid.uuid4()}"),
                fx.hit(self.me, "memory", travel), fx.hit(self.me, "memory", project)]
        items = self.records.hydrate([self.me], hits)
        self.assertEqual([(i.key, i.title, i.snippet) for i in items],
                         [(core, "Is a vegetarian", "core"), (travel, "Prefers window seats", "travel"),
                          (project, "Ships on Fridays", "episodic")])

    def test_instruction_and_part_hits_take_the_latest_versions_name(self):
        """InstructionService.searchInstructions and PartService.searchParts hydrate a hit from the latest row of
        an item the customer can reach; here that is the items the partition created."""
        instruction, part, theirs = _id("INS"), _id("PRT"), _id("INS")
        self.cloud.put("instruction", fx.instruction_row(self.me, instruction, 1, "Old name", "Speak like a pirate."))
        self.cloud.put("instruction", fx.instruction_row(self.me, instruction, 2, "Pirate", "Speak like a pirate!"))
        self.cloud.put("part", fx.part_row(self.me, part, 3, "Tone", "Be warm and brief."))
        self.cloud.put("instruction", fx.instruction_row(self.other, theirs, 1, "Theirs", "Not mine."))
        items = self.records.hydrate([self.me], [fx.hit(self.me, "part", part), fx.hit(self.me, "instruction", theirs),
                                                 fx.hit(self.me, "instruction", _id("INS")),
                                                 fx.hit(self.me, "instruction", instruction)])
        self.assertEqual([(i.kind, i.key, i.title, i.meta) for i in items],
                         [("part", part, "Tone", {"partId": part, "version": 3}),
                          ("instruction", instruction, "Pirate", {"instructionId": instruction, "version": 2})])

    def test_results_read_the_items_found_and_none_of_the_others_their_creator_has(self):
        """A granted item's creator may have thousands: a search costs what it found."""
        found = {}
        for kind, row, prefix in (("instruction", fx.instruction_row, "INS"), ("part", fx.part_row, "PRT")):
            keys = [_id(prefix) for _ in range(30)]
            for n, key in enumerate(keys):
                for version in (1, 2):
                    self.cloud.put(kind, row(self.other, key, version, f"{key} v{version}", "Be warm and brief."))
            found[kind] = keys[:12]
        client = Recording(self.cloud.client)
        records = self.cloud.records(client=client)
        hits = [fx.hit(self.other, kind, key) for kind, keys in found.items() for key in keys for _ in (0, 1)]
        items = records.hydrate([self.me, self.other], hits)
        self.assertEqual([(i.key, i.title) for i in items], [(h.ref.key, f"{h.ref.key} v2") for h in hits])
        self.assertEqual({name for name, _ in client.calls}, {"query"})
        asked = [plain_item(request["ExpressionAttributeValues"])[":id"] for _, request in client.calls]
        self.assertEqual(sorted(asked), sorted(found["instruction"] + found["part"]))
        self.assertEqual({(request["Limit"], request.get("IndexName")) for _, request in client.calls}, {(1, None)})

    def test_a_keyword_only_hit_has_no_score(self):
        """UnifiedSearchService.toResult: score is null for a keyword match."""
        memory = f"MEM#{uuid.uuid4()}"
        self.cloud.put("memory", fx.memory_row(self.me, memory, "Prefers window seats"))
        (item,) = self.records.hydrate([self.me], [fx.hit(self.me, "memory", memory, cosine=None, keyword_rank=1,
                                                          vector_rank=None)])
        self.assertEqual((item.score, item.match), (None, "keyword"))

    def test_order_holds_across_kinds_and_more_keys_than_one_batch(self):
        keys = [f"MEM#{uuid.uuid4()}" for _ in range(BATCH_GET_KEYS + 35)]
        for n, key in enumerate(keys):
            self.cloud.put("memory", fx.memory_row(self.me, key, f"Memory {n}"))
        part = _id("PRT")
        self.cloud.put("part", fx.part_row(self.me, part, 1, "Tone", "Be warm and brief."))
        hits = [fx.hit(self.me, "memory", key) for key in reversed(keys)]
        hits.insert(50, fx.hit(self.me, "part", part))
        hits.append(fx.hit(self.me, "memory", keys[0]))
        items = self.records.hydrate([self.me], hits)
        self.assertEqual([i.key for i in items], [h.ref.key for h in hits])
        self.assertEqual(items[0].title, f"Memory {len(keys) - 1}")

    def test_a_kind_without_a_table_passes_only_when_the_host_says_so(self):
        """UnifiedSearchService.search: a type with no enrichment rule passes through as it is."""
        email = fx.hit(self.me, "email", "E1", text="Re: tickets")
        self.assertEqual(self.records.hydrate([self.me], [email]), [])
        passing = self.cloud.records(passthrough_kinds=["email"])
        (item,) = passing.hydrate([self.me], [email, fx.hit(self.other, "email", "E2")])
        self.assertEqual((item.partition, item.key, item.title, item.snippet), (self.me, "E1", None, "Re: tickets"))


class IsolationTest(_Cloud):
    def test_another_customers_item_is_never_returned_even_by_its_key(self):
        mine, theirs = self.one_of_each(self.me), self.one_of_each(self.other)
        for kind in KINDS:
            key, parent = theirs[kind]
            with self.subTest(kind=kind, call="load"):
                self.assertIsNone(self.records.load(self.me, kind, key, parent=parent))
                self.assertIsNotNone(self.records.load(self.other, kind, key, parent=parent))
            with self.subTest(kind=kind, call="exists"):
                self.assertFalse(self.records.exists(self.me, kind, key, parent=parent))
                self.assertTrue(self.records.exists(self.other, kind, key, parent=parent))
            with self.subTest(kind=kind, call="hydrate"):
                as_mine = fx.hit(self.me, kind, key, parent=parent)
                as_theirs = fx.hit(self.other, kind, key, parent=parent)
                self.assertEqual(self.records.hydrate([self.me], [as_mine]), [])
                self.assertEqual(self.records.hydrate([self.me], [as_theirs]), [])
                self.assertEqual(len(self.records.hydrate([self.other], [as_theirs])), 1)
                own = fx.hit(self.me, kind, mine[kind][0], parent=mine[kind][1])
                self.assertEqual([i.key for i in self.records.hydrate([self.me], [as_theirs, own, as_mine])],
                                 [mine[kind][0]])

    def test_a_message_of_my_conversation_is_not_reached_through_anothers(self):
        mine, theirs = self.one_of_each(self.me), self.one_of_each(self.other)
        self.assertIsNone(self.records.load(self.me, "conversation", theirs["conversation"][0],
                                            parent=mine["conversation"][1]))
        self.assertIsNone(self.records.load(self.other, "conversation", mine["conversation"][0],
                                            parent=mine["conversation"][1]))

    def test_a_row_of_another_customer_that_the_table_answers_with_is_dropped(self):
        """The filter of the request is not all that keeps it out."""
        theirs = self.one_of_each(self.other)
        records = self.cloud.records(client=Unfiltered(self.cloud.client))
        for kind in ("instruction", "part"):
            key, _ = theirs[kind]
            with self.subTest(kind=kind):
                self.assertIsNone(records.load(self.me, kind, key))
                self.assertFalse(records.exists(self.me, kind, key))
                self.assertEqual(records.hydrate([self.me], [fx.hit(self.me, kind, key)]), [])
                self.assertIsNotNone(records.load(self.other, kind, key))

    def test_every_request_names_the_customer(self):
        """The control behind the negative tests: no Scan; a customer-keyed table is read by the customer id; a
        message only after the customer's own conversation row; an instruction or part with the customer as the
        creator the request filters by or queries."""
        mine = self.one_of_each(self.me)
        client = Recording(self.cloud.client)
        records = self.cloud.records(client=client)
        tables = self.cloud.tables
        for kind in KINDS:
            key, parent = mine[kind]
            self.assertIsNotNone(records.load(self.me, kind, key, parent=parent))
            self.assertTrue(records.exists(self.me, kind, key, parent=parent))
            self.assertEqual(len(records.hydrate([self.me], [fx.hit(self.me, kind, key, parent=parent)])), 1)
            self.assertEqual([k for k, _ in records.iter_keys(self.me, kind)], [key])
        owned_conversations: set[str] = set()
        by_customer = (tables.conversations, tables.memories)
        for operation, request in client.calls:
            self.assertIn(operation, ("get_item", "query", "batch_get_item"))
            if operation == "get_item":
                key = plain_item(request["Key"])
                if request["TableName"] in by_customer:
                    self.assertEqual(key["customerId"], self.me)
                    owned_conversations.add(key.get("conversationId"))
                else:
                    self.assertEqual(request["TableName"], tables.messages)
                    self.assertIn(key["conversationId"], owned_conversations)
            elif operation == "batch_get_item":
                for table, wanted in request["RequestItems"].items():
                    self.assertIn(table, by_customer)
                    self.assertEqual({plain_item(k)["customerId"] for k in wanted["Keys"]}, {self.me})
            else:
                values = plain_item(request["ExpressionAttributeValues"])
                names = request["ExpressionAttributeNames"]
                if request["TableName"] in by_customer:
                    self.assertEqual((names["#pk"], values[":pk"]), ("customerId", self.me))
                elif request["TableName"] == tables.messages:
                    self.assertIn(values[":pk"], owned_conversations)
                elif "IndexName" in request:
                    self.assertEqual((names["#pk"], values[":pk"]), ("creator", self.me))
                else:
                    self.assertEqual(request["FilterExpression"], "#creator = :partition")
                    self.assertEqual((names["#creator"], values[":partition"]), ("creator", self.me))

    def test_unusable_arguments_read_nothing(self):
        client = Recording(self.cloud.client)
        records = self.cloud.records(client=client)
        for partition, kind, key in (("", "memory", "MEM#1"), (self.me, "memory", ""), (self.me, "email", "E1"), (None, "memory", "MEM#1")):
            self.assertIsNone(records.load(partition, kind, key))
            self.assertEqual(records.exists(partition, kind, key), kind == "email")
        self.assertEqual(records.hydrate([], [fx.hit(self.me, "memory", "MEM#1")]), [])
        self.assertEqual(list(records.iter_keys("", "memory")), [])
        self.assertEqual(client.calls, [])


class IterTest(_Cloud):
    def test_the_keys_and_versions_of_what_load_would_return(self):
        mine = self.one_of_each(self.me)
        self.one_of_each(self.other)
        self.exchange("ok", "thanks")
        self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May.", archived_at="2026-12-21T00:00:00Z")
        self.cloud.put("instruction", fx.instruction_row(self.me, mine["instruction"][0], 2, "Pirate", "Arr."))
        expected = {"conversation": fx.UPDATED_MS, "memory": 1, "instruction": 2, "part": 1}
        for kind in KINDS:
            with self.subTest(kind=kind):
                self.assertEqual(list(self.records.iter_keys(self.me, kind)), [(mine[kind][0], expected[kind])])
                (doc,) = self.records.iter_docs(self.me, kind)
                self.assertEqual(doc, self.records.load(self.me, kind, mine[kind][0], parent=mine[kind][1]))
        self.assertEqual(list(self.records.iter_keys(fx.new_customer(), "conversation")), [])

    def test_exchanges_come_in_order_and_from_a_conversation_on(self):
        made = sorted((conversation_id, reply) for conversation_id, _, reply in (
            self.exchange("Which kettle?", f"The copper one of shelf {n}, for its spout.") for n in range(4)))
        for n in range(3):
            reply = _id("M")
            self.cloud.put("message", fx.message_row(self.me, made[1][0], reply, "assistant", f"And a lid, number {n}, of copper."))
            made.append((made[1][0], reply))
        made.sort()
        self.exchange("Which kettle?", "Somebody else's, of steel.", customer=self.other)
        client = Recording(self.cloud.client)
        records = self.cloud.records(client=client)

        def listed(**options):
            return [(doc.parent, doc.key) for doc in records.iter_docs(self.me, "conversation", **options)]

        self.assertEqual(made, listed())
        client.calls.clear()
        start = made[5][0]
        self.assertEqual([one for one in made if one[0] >= start], listed(from_conversation=start))
        read = [request["ExpressionAttributeValues"][":pk"]["S"] for _, request in client.calls]
        self.assertEqual([self.me, *dict.fromkeys(one for one, _ in made if one >= start)], read, "no other's messages")
        self.assertEqual([], listed(from_conversation="Z"))


class ServingTest(_Cloud):
    def test_only_the_kinds_it_serves(self):
        mine = self.one_of_each(self.me)
        memories_only = self.cloud.records(kinds=["memory"])
        self.assertIsNotNone(memories_only.load(self.me, "memory", mine["memory"][0]))
        self.assertIsNone(memories_only.load(self.me, "part", mine["part"][0]))
        self.assertEqual(memories_only.hydrate([self.me], [fx.hit(self.me, "part", mine["part"][0])]), [])
        self.assertEqual(list(memories_only.iter_keys(self.me, "part")), [])
        with self.assertRaises(ValueError):
            DynamoRecords(self.cloud.tables, client=self.cloud.client, kinds=["email"])

    def test_every_call_is_counted(self):
        mine = self.one_of_each(self.me)
        self.records.load(self.me, "memory", mine["memory"][0])
        self.records.exists(self.me, "memory", mine["memory"][0])
        self.records.hydrate([self.me], [])
        list(self.records.iter_keys(self.me, "memory"))
        with self.assertRaises(ParentUnknown):
            self.records.load(self.me, "conversation", "M1")
        for operation in ("load", "exists", "hydrate", "iter"):
            self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="dynamo_records", operation=operation), 1)
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="dynamo_records", operation="load",
                                         code="ParentUnknown"), 1)


class _Batches:
    """batch_get_item that leaves keys unprocessed: `hold` of every request, `rounds` times."""

    def __init__(self, hold: int, rounds: int):
        self.hold, self.rounds, self.requests = hold, rounds, []

    def batch_get_item(self, RequestItems):
        (table, wanted), = RequestItems.items()
        keys = wanted["Keys"]
        self.requests.append(len(keys))
        held = keys[:self.hold] if self.rounds > 0 else []
        self.rounds -= 1
        answered = keys[len(held):]
        return {"Responses": {table: [{**key, "text": {"S": "T"}} for key in answered]},
                "UnprocessedKeys": {table: {"Keys": held}} if held else {}}


class BatchGetTest(unittest.TestCase):
    def _hits(self, count):
        return [fx.hit("CU-1", "memory", f"MEM#{n}") for n in range(count)]

    def test_keys_go_a_hundred_at_a_time_and_unprocessed_ones_again(self):
        client = _Batches(hold=7, rounds=2)
        records = DynamoRecords(DynamoTables(), client=client, backoff_seconds=0)
        items = records.hydrate(["CU-1"], self._hits(230))
        self.assertEqual([i.key for i in items], [f"MEM#{n}" for n in range(230)])
        self.assertEqual(client.requests, [100, 7, 7, 100, 30])

    def test_a_key_is_asked_for_once(self):
        client = _Batches(hold=0, rounds=0)
        records = DynamoRecords(DynamoTables(), client=client, backoff_seconds=0)
        self.assertEqual(len(records.hydrate(["CU-1"], self._hits(3) + self._hits(3))), 6)
        self.assertEqual(client.requests, [3])

    def test_keys_never_answered_fail_the_call_with_a_code(self):
        client = _Batches(hold=1, rounds=99)
        records = DynamoRecords(DynamoTables(), client=client, batch_retries=3, backoff_seconds=0)
        with self.assertRaises(RecordsUnavailable) as raised:
            records.hydrate(["CU-1"], self._hits(2))
        self.assertEqual(str(raised.exception), CODE_BATCH_INCOMPLETE)
        self.assertEqual(client.requests, [2, 1, 1, 1])

    def test_the_production_table_names_are_the_defaults(self):
        """DynamoDBConstants (genai-proxy-server constants.kt): CONVERSATION_TABLE, MESSAGE_TABLE,
        CUSTOMER_MEMORY_TABLE, INSTRUCTION_TABLE, PART_TABLE, INSTRUCTION_CREATOR_GSI_KEY,
        PART_CREATOR_GSI."""
        self.assertEqual(DynamoTables(), DynamoTables(
            conversations="Conversation", messages="Message", memories="CustomerMemory",
            instructions="Instructions", parts="Parts", instructions_by_creator="creatorIndexV2",
            parts_by_creator="creatorIndex"))


if __name__ == "__main__":
    unittest.main()
