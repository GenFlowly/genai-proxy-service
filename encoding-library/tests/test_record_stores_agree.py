"""The same items in the cloud's tables and in the Mac's item store are the
same documents: an index built offline is the one the cloud builds."""
import unittest
import uuid

import records_fixtures as fx

AT = "2026-12-21T09:00:00Z"
KINDS = ("conversation", "memory", "instruction", "part")


def _id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


@unittest.skipUnless(fx.dynamo_endpoint(), fx.SKIP_REASON)
class AgreementTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cloud = fx.DynamoSandbox()
        cls.addClassCleanup(cls.cloud.close)

    def setUp(self):
        self.mac = fx.SqliteSandbox()
        self.addCleanup(self.mac.close)
        self.me = fx.new_customer()
        self.on_cloud, self.on_mac = self.cloud.records(), self.mac.records()

    def put(self, what, row):
        self.cloud.put(what, row)
        self.mac.put(what, row, self.me)

    def exchange(self, user, assistant, *, user_updated=fx.UPDATED, **conversation):
        """(reply id, conversation id)"""
        conversation_id, question, reply = _id("C"), _id("M"), _id("M")
        self.put("conversation", fx.conversation_row(self.me, conversation_id, **conversation))
        if user is not None:
            self.put("message", fx.message_row(self.me, conversation_id, question, "user", user, updated=user_updated))
        self.put("message", fx.message_row(self.me, conversation_id, reply, "assistant", assistant,
                                           previous=question if user is not None else ""))
        return reply, conversation_id

    def agree(self, kind, key, parent=None):
        cloud = self.on_cloud.load(self.me, kind, key, parent=parent)
        self.assertEqual(self.on_mac.load(self.me, kind, key, parent=parent), cloud)
        for store in (self.on_cloud, self.on_mac):
            self.assertEqual(store.exists(self.me, kind, key, parent=parent), cloud is not None)
        return cloud

    def test_exchanges(self):
        reply = "Lisbon is warm and quiet in May."
        long_user, long_reply = "a\U0001F600" * 15_000, "\U0001F600" * 15_001
        for name, arguments, indexed in (
                ("plain", dict(user="Where should we go in May?", assistant=reply), True),
                ("build", dict(user="Refactor the parser", assistant=reply, space="build"), True),
                ("no question", dict(user=None, assistant=reply), True),
                ("over the caps", dict(user=long_user, assistant=long_reply), True),
                ("question changed last", dict(user="Where to?", assistant=reply, user_updated=AT), True),
                ("a failed reply", dict(user="Where should we go in May?", assistant=""), True),
                ("short", dict(user=" ok ", assistant="thanks\n"), True),
                ("without a word", dict(user=" ", assistant="\n"), False),
                ("archived", dict(user="Where should we go?", assistant=reply, archived_at=AT), False)):
            with self.subTest(name):
                self.assertEqual(self.agree("conversation", *self.exchange(**arguments)) is not None, indexed)

    def test_a_question_is_no_document(self):
        conversation, question = _id("C"), _id("M")
        self.put("conversation", fx.conversation_row(self.me, conversation))
        self.put("message", fx.message_row(self.me, conversation, question, "user", "Where should we go in May, and why?"))
        self.assertIsNone(self.agree("conversation", question, conversation))

    def test_memories(self):
        for name, fields in (("plain", {}), ("with a category", dict(category="travel", kind="CORE", version=7)),
                             ("in a project", dict(placements={"PRJ-1": "CORE"}))):
            with self.subTest(name):
                key = f"MEM#{uuid.uuid4()}"
                self.put("memory", fx.memory_row(self.me, key, "Prefers window seats", **fields))
                self.assertIsNotNone(self.agree("memory", key))
        self.put("memory", {"customerId": self.me, "memoryId": "MEMOP#1#a", "text": "bookkeeping", "createdAt": AT})
        self.assertIsNone(self.agree("memory", "MEMOP#1#a"))

    def test_instructions_and_parts_at_their_latest_version(self):
        instruction, bare, part, unnamed = _id("INS"), _id("INS"), _id("PRT"), _id("PRT")
        for version in range(1, 12):
            self.put("instruction", fx.instruction_row(self.me, instruction, version, f"Haiku {version}", "Answer in haiku.",
                                                       category="Writing", tags=["short", "poetry"], created=AT))
            self.put("part", fx.part_row(self.me, part, version, "Tone", f"Be warm, draft {version}."))
        self.put("instruction", fx.instruction_row(self.me, bare, 1, "", "Speak like a pirate."))
        self.put("part", fx.part_row(self.me, unnamed, 1, "", "Cite your sources."))
        doc = self.agree("instruction", instruction)
        self.assertEqual((doc.version, doc.text), (11, "Haiku 11\nWriting\nshort, poetry\n\nAnswer in haiku."))
        self.assertEqual(self.agree("instruction", bare).text, "Speak like a pirate.")
        self.assertEqual(self.agree("part", part).version, 11)
        self.assertEqual(self.agree("part", unnamed).text, "Cite your sources.")

    def test_what_each_lists_and_shows(self):
        keys = {"conversation": self.exchange("Where should we go in May?", "Lisbon is warm and quiet in May."),
                "memory": (f"MEM#{uuid.uuid4()}", None), "instruction": (_id("INS"), None),
                "part": (_id("PRT"), None)}
        self.put("memory", fx.memory_row(self.me, keys["memory"][0], "Prefers the train", category="travel"))
        self.put("instruction", fx.instruction_row(self.me, keys["instruction"][0], 2, "Pirate", "Speak like a pirate."))
        self.put("part", fx.part_row(self.me, keys["part"][0], 1, "Tone", "Be warm and brief."))
        self.put("instruction", {**fx.instruction_row(self.me, _id("INS"), 1, "Old", "Gone."), "is_delete": True})
        archived, archived_parent = self.exchange("Where should we go in May?", "Nowhere, it is archived.", archived_at=AT)
        hits = [fx.hit(self.me, "conversation", archived, parent=archived_parent)]
        for kind in KINDS:
            key, parent = keys[kind]
            hits.append(fx.hit_of(self.on_cloud.load(self.me, kind, key, parent=parent), text=f"a chunk of the {kind}"))
            listed = list(self.on_cloud.iter_docs(self.me, kind))
            self.assertEqual([d.key for d in listed], [key])
            self.assertEqual(list(self.on_mac.iter_docs(self.me, kind)), listed)
            self.assertEqual(list(self.on_mac.iter_keys(self.me, kind)), list(self.on_cloud.iter_keys(self.me, kind)))
        shown = self.on_cloud.hydrate([self.me], hits)
        self.assertEqual([i.kind for i in shown], list(KINDS))
        self.assertEqual(self.on_mac.hydrate([self.me], hits), shown)


if __name__ == "__main__":
    unittest.main()
