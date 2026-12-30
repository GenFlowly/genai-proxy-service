"""The vector entry of a stored item says what the earlier pipeline's row said of it: the copy of those rows
(adapters.zilliz_copy) relies on their texts being the item's.

An item is seeded as the proxy stores it, loaded by a record store, and taken
through the text index and the pipeline's store step to ZillizVectors.record.
Beside it, the request the proxy once sent for the same item becomes a row as the
Lambdas made it (engine_rows.py). What the row says, the entry says."""
import json
import unittest
import uuid
from pathlib import Path

import engine_rows
import records_fixtures as fx
from encoding_library.adapters.memory import MemoryPending, MemoryText
from encoding_library.adapters.zilliz import ZillizVectors, chunk_id, made_with
from encoding_library.adapters.zilliz_by_type import PLACES
from encoding_library.core import ModelSpec, Rag, RagConfig, StaticRegistry, embed_everything
from encoding_library.core.pipeline import batch
from encoding_library.core.pipeline.stores import PendingItem
from encoding_library.core.types import Chunk

SPEC = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=4, max_tokens=32_000)
TABLE_KEYS = {"conversation": ("Conversation", ("customerId", "conversationId")),
              "message": ("Message", ("conversationId", "messageId")),
              "memory": ("CustomerMemory", ("customerId", "memoryId")),
              "instruction": ("Instructions", ("instructionId", "version")), "part": ("Parts", ("partId", "version"))}


def _id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4()}"


def _cut(text: str) -> list[tuple[str, list[float]]]:
    """The text in two chunks, each with a vector."""
    return [(text[:25], [1.0, 0.0, 0.0, 0.0]), (text[25:], [0.0, 1.0, 0.0, 0.0])]


class _Written:
    """The vector index of a store step: keeps the rows ZillizVectors would insert."""

    def __init__(self):
        self.index = ZillizVectors(lambda partition: None)
        self.records: list[dict] = []

    def upsert(self, partition, kind, spec, rows) -> int:
        self.records += [self.index.record(partition, kind, spec, row) for row in rows]
        return len(rows)


class _VectorRows:
    def setUp(self):
        super().setUp()
        self.me = fx.new_customer()
        self.rows: dict[tuple, dict] = {}

    def put(self, what, row):
        self.sandbox.put(what, row, account=self.me)
        table, names = TABLE_KEYS[what]
        self.rows[(table, *(row[name] for name in names))] = row

    # --- the request the proxy sent, by kind: (key, parent, client, data) ----------
    def conversation(self, *, client="REACT_APP", sent_client="REACT_APP", **fields):
        """ConversationIndexingService.indexExchangeAsync sent the request's client, which the reply's row keeps;
        retryExchange sent that row's, "web" when blank. The title was always ""."""
        conversation, question, reply = _id("C"), _id("M"), _id("M")
        self.put("conversation", fx.conversation_row(self.me, conversation, title="Trip to Lisbon", **fields))
        self.put("message", fx.message_row(self.me, conversation, question, "user", "Where should we go in May?"))
        self.put("message", {**fx.message_row(self.me, conversation, reply, "assistant", "Lisbon is warm and quiet in May.",
                                              previous=question), "client": client})
        return reply, conversation, sent_client, dict(
            conversation_key=conversation, message_key=reply, title="", created_at=fx.CREATED,
            text="User: Where should we go in May?\nAssistant: Lisbon is warm and quiet in May.")

    def memory(self, *, label="travel", **fields):
        """MemoryVectorService.embed: "[memory] " and the category, else the kind; EncodeMemoryPayload
        (providers/RetrievalServerClient.kt) sends client "memory"."""
        key = f"MEM#{uuid.uuid4()}"
        text = "Prefers window seats on long flights"
        self.put("memory", fx.memory_row(self.me, key, text, **fields))
        return key, None, "memory", dict(memory_key=key, memory_value=text, title=f"[memory] {label}", created_at=fx.CREATED)

    def instruction(self, **persona):
        """InstructionService.encodeInstructionAsync."""
        key = _id("INS")
        self.put("instruction", fx.instruction_row(self.me, key, 1, "Old name", "Speak like a pirate."))
        self.put("instruction", fx.instruction_row(self.me, key, 2, "Haiku", "Answer every question in haiku.", **persona))
        return key, None, "instruction", dict(
            instruction_id=key, version=2, name="Haiku", instructions="Answer every question in haiku.",
            category=persona.get("category"), tags=persona.get("tags"), created_at=fx.CREATED)

    def part(self):
        """PartService.indexVersion."""
        key = _id("PRT")
        self.put("part", fx.part_row(self.me, key, 3, "Tone of voice", "Be warm and brief, and cite your sources."))
        return key, None, "part", dict(part_id=key, version=3, name="Tone of voice", created_at=fx.CREATED,
                                      text="Be warm and brief, and cite your sources.")

    # --- the three rows ------------------------------------------------------------
    def stored(self, kind, key, parent):
        """(the document's text, its Milvus rows) through the text index and the pipeline's store step."""
        doc = self.sandbox.records().load(self.me, kind, key, parent=parent)
        pieces = _cut(doc.text)
        rag = Rag(RagConfig(), text=MemoryText(), vectors=_Written(), pending=MemoryPending(), vendors={},
                  registry=StaticRegistry([SPEC]), may_embed=embed_everything)
        rag.text.put(doc, [Chunk(n, text) for n, (text, _) in enumerate(pieces)])
        row = PendingItem(self.me, kind, key, doc.version, "batch")
        rag.pending.upsert(row)
        self.assertTrue(batch.store_item(rag, row, SPEC, rag.text.chunks(self.me, kind, key), [v for _, v in pieces], 0.0))
        return doc.text, rag.vectors.records

    def earlier(self, kind, key, parent, client, data):
        """(the text the Lambdas embedded of the proxy's request, the rows they made of it)."""
        text = engine_rows.lambda_text(kind, data)
        return text, engine_rows.lambda_rows(
            kind, key, _cut(text), customer_id=self.me, title=data["name" if kind in ("instruction", "part") else "title"],
            client=client, created_at=data["created_at"], parent=parent, version=data.get("version"), category=data.get("category"))

    def agree(self, kind, request) -> dict:
        key, parent, client, data = request
        text, records = self.stored(kind, key, parent)
        expected = self.earlier(kind, key, parent, client, data)
        self.assertEqual(text, expected[0])
        self.assertEqual(len({row.pop("made_from") for row in records}), 1)
        scope = "chat" if kind == "conversation" else ""
        same = ("customer_id", "vector", "title", "client", "created_at")
        stored = self.sandbox.records().load(self.me, kind, key, parent=parent)
        self.assertEqual(records, [
            {**{name: row[name] for name in same}, "text": row["note_value"], "category": row.get("category", ""),
             "version": row.get("version", stored.version), "id": chunk_id(self.me, kind, SPEC.id, key, n), "kind": kind,
             "family": SPEC.id, "model": SPEC.id, "made_with": made_with(SPEC), "item_key": row[PLACES[kind][0].key_field],
             "n": n, "parent": parent or "", "scope": scope} for n, row in enumerate(expected[1])])
        return records[0]

    def test_every_kinds_row_is_the_earlier_pipelines(self):
        requests = {"conversation": self.conversation(), "memory": self.memory(category="travel", kind="CORE"),
                    "instruction": self.instruction(category="Writing", tags=["poetry", "short"]),
                    "part": self.part()}
        self.assertEqual(set(requests), set(PLACES))
        found = {}
        for kind, request in requests.items():
            with self.subTest(kind=kind):
                record = self.agree(kind, request)
                found[kind] = (record["title"], record["client"], record.get("category"))
        self.assertEqual(found, {
            "conversation": ("", "REACT_APP", ""), "memory": ("[memory] travel", "memory", ""),
            "instruction": ("Haiku", "instruction", "Writing"),
            "part": ("Tone of voice", "part", "")})

    def test_items_without_a_category_a_title_or_a_client(self):
        self.assertEqual(self.agree("memory", self.memory(label="core", kind="CORE"))["title"], "[memory] core")
        self.assertEqual(self.agree("instruction", self.instruction())["category"], "")
        self.assertEqual(self.agree("conversation", self.conversation(client="", sent_client="web"))["client"], "web")

    def test_an_instruction_and_a_part_are_indexed_as_the_text_the_proxy_knows(self):
        """The proxy tells by it which passage a search found (CurrentTextTest reads the same file): another form
        needs its rule there first."""
        cases = json.loads((Path(__file__).parent / "fixtures" / "indexed_item_texts.json").read_text(encoding="utf-8"))["cases"]
        for case in cases:
            kind, key = case["kind"].lower(), _id("X")
            row = fx.part_row(self.me, key, 1, case["name"], case["text"]) if kind == "part" else fx.instruction_row(
                self.me, key, 1, case["name"], case["text"], category=case["category"], tags=case["tags"])
            self.put(kind, row)
            with self.subTest(case["name"]):
                self.assertEqual(self.sandbox.records().load(self.me, kind, key).text, case["library"])

    # --- what the copies must not do -------------------------------------------------
    def test_a_rename_is_not_a_new_version_and_shows_at_once(self):
        records = self.sandbox.records()
        reply, conversation, *_ = self.conversation()
        before = records.load(self.me, "conversation", reply, parent=conversation)
        self.put("conversation", fx.conversation_row(self.me, conversation, title="A new name",
                                                     updated="2026-12-22T08:00:00Z"))
        self.assertEqual(records.load(self.me, "conversation", reply, parent=conversation), before)
        self.assertEqual(list(records.iter_keys(self.me, "conversation")), [(reply, before.version)])

        key, *_ = self.instruction()
        first = records.load(self.me, "instruction", key)
        self.put("instruction", fx.instruction_row(self.me, key, 2, "Haiku", "Answer every question in haiku.",
                                                   category="Writing"))
        generated = records.load(self.me, "instruction", key)
        self.assertEqual((first.meta.get("category"), generated.meta["category"]), (None, "Writing"))
        self.assertEqual(generated.version, first.version)

    def test_a_search_result_has_the_items_title_now_and_none_of_the_copies(self):
        text = MemoryText()
        rag = Rag(RagConfig(), text=text, vectors=None, records=self.sandbox.records(), vendors={},
                  registry=StaticRegistry([SPEC]), may_embed=embed_everything)
        conversation, instruction = self.conversation(), self.instruction(category="Writing")
        for kind, (key, parent, *_) in (("conversation", conversation), ("instruction", instruction)):
            doc = rag.records.load(self.me, kind, key, parent=parent)
            text.put(doc, [Chunk(0, doc.text)])
        self.put("conversation", fx.conversation_row(self.me, conversation[1], title="Lisbon, renamed"))
        shown = {i.kind: (i.title, dict(i.meta)) for i in rag.search([self.me], "Lisbon").items}
        self.assertEqual(shown, {
            "conversation": ("Lisbon, renamed", {"conversationId": conversation[1], "messageId": conversation[0]})})
        (haiku,) = rag.search([self.me], "haiku").items
        self.assertEqual((haiku.title, haiku.meta), ("Haiku", {"instructionId": instruction[0], "version": 2}))


class SqliteVectorRowsTest(_VectorRows, unittest.TestCase):
    def setUp(self):
        self.sandbox = fx.SqliteSandbox()
        self.addCleanup(self.sandbox.close)
        super().setUp()


@unittest.skipUnless(fx.dynamo_endpoint(), fx.SKIP_REASON)
class DynamoVectorRowsTest(_VectorRows, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sandbox = fx.DynamoSandbox()
        cls.addClassCleanup(cls.sandbox.close)


if __name__ == "__main__":
    unittest.main()
