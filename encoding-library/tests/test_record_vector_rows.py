"""The vector row of a stored item is the row the Lambdas write for it.

An item is seeded as the proxy stores it, loaded by a record store, and taken
through the text index and the pipeline's store step to ZillizVectors.record.
Beside it, the request the proxy sends for the same item
(models/encoding/EncodingModels.kt) becomes a row through the item's
processor, both as sent and as the pipeline reloads it from the source table
(encoding-server services/content_source.py). The three are equal, field for
field."""
import importlib.util
import unittest
import uuid
from pathlib import Path
from unittest import mock

import records_fixtures as fx
from encoding_library.adapters.memory import MemoryPending, MemoryText
from encoding_library.adapters.zilliz import DEFAULT_KINDS, ZillizVectors, chunk_id
from encoding_library.core import ModelSpec, Rag, RagConfig, StaticRegistry, embed_everything
from encoding_library.core.pipeline import batch
from encoding_library.core.pipeline.stores import PendingItem
from encoding_library.core.types import Chunk

CONTENT_SOURCE = Path(__file__).resolve().parents[2] / "encoding-server" / "services" / "content_source.py"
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


def _both_cases(**fields) -> dict:
    """EncodingModels.kt sends every field in snake_case and in camelCase."""
    out = dict(fields)
    for name, value in fields.items():
        head, *tail = name.split("_")
        out[head + "".join(part.title() for part in tail)] = value
    return out


class _Written:
    """The vector index of a store step: keeps the rows ZillizVectors would insert."""

    def __init__(self):
        self.index = ZillizVectors(lambda partition: None)
        self.records: list[dict] = []

    def upsert(self, partition, kind, spec, rows) -> int:
        self.records += [self.index.record(partition, kind, row) for row in rows]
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

    # --- the request the proxy sends, by kind: (key, parent, client, data) ---------
    def conversation(self, *, client="REACT_APP", sent_client="REACT_APP", **fields):
        """ConversationIndexingService.indexExchangeAsync sends the request's client, which the reply's row keeps;
        retryExchange sends that row's, "web" when blank. The title is always ""."""
        conversation, question, reply = _id("C"), _id("M"), _id("M")
        self.put("conversation", fx.conversation_row(self.me, conversation, title="Trip to Lisbon", **fields))
        self.put("message", fx.message_row(self.me, conversation, question, "user", "Where should we go in May?"))
        self.put("message", {**fx.message_row(self.me, conversation, reply, "assistant", "Lisbon is warm and quiet in May.",
                                              previous=question), "client": client})
        return reply, conversation, "CONVERSATION", sent_client, _both_cases(
            conversation_key=conversation, message_key=reply, title="", created_at=fx.CREATED,
            text="User: Where should we go in May?\nAssistant: Lisbon is warm and quiet in May.")

    def memory(self, *, label="travel", **fields):
        """MemoryVectorService.embed: "[memory] " and the category, else the kind; EncodeMemoryPayload
        (providers/RetrievalServerClient.kt) sends client "memory"."""
        key = f"MEM#{uuid.uuid4()}"
        text = "Prefers window seats on long flights"
        self.put("memory", fx.memory_row(self.me, key, text, **fields))
        return key, None, "MEMORY", "memory", _both_cases(memory_key=key, memory_value=text, title=f"[memory] {label}",
                                                          created_at=fx.CREATED)

    def instruction(self, **persona):
        """InstructionService.encodeInstructionAsync."""
        key = _id("INS")
        self.put("instruction", fx.instruction_row(self.me, key, 1, "Old name", "Speak like a pirate."))
        self.put("instruction", fx.instruction_row(self.me, key, 2, "Haiku", "Answer every question in haiku.", **persona))
        return key, None, "INSTRUCTION", "instruction", _both_cases(
            instruction_id=key, version=2, name="Haiku", instructions="Answer every question in haiku.",
            category=persona.get("category"), tags=persona.get("tags"), created_at=fx.CREATED)

    def part(self):
        """PartService.indexVersion."""
        key = _id("PRT")
        self.put("part", fx.part_row(self.me, key, 3, "Tone of voice", "Be warm and brief, and cite your sources."))
        return key, None, "PART", "part", _both_cases(part_id=key, version=3, name="Tone of voice", created_at=fx.CREATED,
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

    def sent(self, data_type, client, data):
        """The state ingest_notes_lambda builds from the proxy's request."""
        from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState

        return MemoryRequestInternalState(data_type=data_type, customer_id=self.me, client=client, raw_data=data,
                                          model_type="voyage", model_name=SPEC.name)

    @staticmethod
    def processed(state):
        """(the text the item's processor encodes, the rows it builds)."""
        from encoding_library.processors.processor_factory import ProcessorFactory

        processor = ProcessorFactory.get_processor(state)
        processor.validate(state)
        text = processor.get_text_to_encode(state)
        return text, processor.prepare_for_vector_db(state, [{"text": piece, "vector": v} for piece, v in _cut(text)])

    def reloaded(self, state):
        """The state as the pipeline passes it on: its text left out, then read back from the source table."""
        located = importlib.util.spec_from_file_location("lambda_content_source", CONTENT_SOURCE)
        source = importlib.util.module_from_spec(located)
        located.loader.exec_module(source)
        pointer = source.to_pointer_state(state.to_dict())
        self.assertNotIn("title", pointer["raw_data"])
        found = self.sent(state.data_type, pointer["client"], pointer["raw_data"])
        with mock.patch.object(source, "_get_item", lambda table, key: self.rows.get((table, *key.values()))):
            found.raw_data = source.load_raw_data(found)
        return found

    def agree(self, kind, request) -> dict:
        key, parent, data_type, client, data = request
        text, records = self.stored(kind, key, parent)
        state = self.sent(data_type, client, data)
        expected = self.processed(state)
        named = DEFAULT_KINDS[kind].id_prefix + key
        self.assertEqual([row["id"] for row in expected[1]], [chunk_id(self.me, named, n) for n in range(len(records))])
        # The one field a Lambda does not write.
        self.assertEqual(len({row.pop("made_from") for row in records}), 1)
        self.assertEqual((text, records), expected)
        if CONTENT_SOURCE.is_file():
            self.assertEqual(self.processed(self.reloaded(state)), expected)
        return records[0]

    def test_every_kinds_row_is_the_lambdas(self):
        requests = {"conversation": self.conversation(), "memory": self.memory(category="travel", kind="CORE"),
                    "instruction": self.instruction(category="Writing", tags=["poetry", "short"]),
                    "part": self.part()}
        self.assertEqual(set(requests), set(DEFAULT_KINDS))
        found = {}
        for kind, request in requests.items():
            with self.subTest(kind=kind):
                record = self.agree(kind, request)
                found[kind] = (record["title"], record["client"], record.get("category"))
        self.assertEqual(found, {
            "conversation": ("", "REACT_APP", None), "memory": ("[memory] travel", "memory", None),
            "instruction": ("Haiku", "instruction", "Writing"),
            "part": ("Tone of voice", "part", "")})

    def test_items_without_a_category_a_title_or_a_client(self):
        self.assertEqual(self.agree("memory", self.memory(label="core", kind="CORE"))["title"], "[memory] core")
        self.assertEqual(self.agree("instruction", self.instruction())["category"], "")
        self.assertEqual(self.agree("conversation", self.conversation(client="", sent_client="web"))["client"], "web")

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
