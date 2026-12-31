"""SqliteRecords over an item store shaped like the Mac sidecar's: the cloud's
documents from the Mac's rows, results kept and dropped as the Mac's search
does, and an account never reads another's row."""
import unittest
from unittest import mock

import records_fixtures as fx
from encoding_library.adapters import _documents as documents
from encoding_library.adapters.sqlite_records import SqliteRecords, SqliteTables
from encoding_library.core import metrics
from encoding_library.core.types import WORDS_ONLY, Doc

KINDS = ("conversation", "memory", "instruction", "part")
ME, OTHER = "local", "CU-other"
AT = "2026-12-20T10:00:00Z"


class _Mac(unittest.TestCase):
    def setUp(self):
        self.mac = fx.SqliteSandbox()
        self.addCleanup(self.mac.close)
        self.records = self.mac.records()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    # Rows as genai-engine/hosts/mac/tests/test_search.py and the engine's turn write them.
    def conversation(self, cid, account=ME, *, space="chat", title=None, **fields):
        self.mac.put("conversation", {"conversationId": cid, "title": title or cid, "customerId": account,
                                      **({"space": space} if space == "build" else {}), **fields}, account)

    def message(self, cid, mid, text, account=ME, *, role="user", prev="", at=AT, **fields):
        self.mac.put("message", {"messageId": mid, "conversationId": cid, "text": text, "role": role, "createdAt": at,
                                 "previousMessageId": prev, "customerId": account, **fields}, account)

    def exchange(self, cid, question, reply, account=ME, *, user="Where should we go in May?",
                 assistant="Lisbon is warm and quiet in May.", **conversation):
        self.conversation(cid, account, **conversation)
        self.message(cid, question, user, account, updatedAt=fx.UPDATED)
        self.message(cid, reply, assistant, account, role="assistant", prev=question, updatedAt=fx.UPDATED)

    def one_of_each(self, account, tag):
        self.exchange(f"C-{tag}", f"M-{tag}-1", f"M-{tag}-2", account)
        self.mac.put("memory", {"memoryId": f"MEM#{tag}", "text": "Prefers the train", "kind": "CORE"}, account)
        self.mac.put("instruction", {"instructionKey": f"I-{tag}#1", "instructionId": f"I-{tag}", "version": 1,
                                     "name": "Pirate", "instructions": "speak like a pirate"}, account)
        self.mac.put("part", {"partKey": f"P-{tag}#0000000001", "partId": f"P-{tag}", "version": 1, "name": "Tone",
                              "text": "Be warm and brief"}, account)
        return {"conversation": (f"M-{tag}-2", f"C-{tag}"), "memory": (f"MEM#{tag}", None),
                "instruction": (f"I-{tag}", None), "part": (f"P-{tag}", None)}


class ConversationTest(_Mac):
    def test_a_reply_and_the_message_it_answers_are_one_exchange(self):
        """The cloud's document from the Mac's message rows: ConversationIndexingService.exchangeText over the
        reply and the row its previousMessageId names; no conversation id is needed to find it."""
        self.exchange("C1", "M1", "M2")
        expected = Doc(partition=ME, kind="conversation", key="M2",
                       text="User: Where should we go in May?\nAssistant: Lisbon is warm and quiet in May.",
                       version=fx.UPDATED_MS, created_at=AT, scope="chat", parent="C1",
                       meta={"conversationId": "C1", "messageId": "M2", "title": "", "client": "web"})
        self.assertEqual(self.records.load(ME, "conversation", "M2"), expected)
        self.assertEqual(self.records.load(ME, "conversation", "M2", parent="C1"), expected)
        self.assertIsNone(self.records.load(ME, "conversation", "M2", parent="C-another"))
        self.assertIsNone(self.records.load(ME, "conversation", "M1"))
        self.assertTrue(self.records.exists(ME, "conversation", "M2", fx.UPDATED_MS))
        self.assertFalse(self.records.exists(ME, "conversation", "M2", 1))

    def test_the_caps_and_the_shortest_exchange_embedded_are_the_clouds(self):
        self.exchange("C1", "M1", "M2", user="a" * 30_005, assistant="\U0001F600" * 15_001)
        self.assertEqual(self.records.load(ME, "conversation", "M2").text,
                         "User: " + "a" * 30_000 + "\nAssistant: " + "\U0001F600" * 15_000)
        self.exchange("C2", "M3", "M4", user="ok", assistant="thanks")
        self.assertTrue(self.records.load(ME, "conversation", "M4").meta[WORDS_ONLY])

    def test_a_question_no_reply_answers_is_a_document_where_the_host_asks_for_it(self):
        self.exchange("C1", "M1", "M2", user="Where to in May?", assistant="Lisbon is warm in May.")
        self.exchange("C2", "M3", "M4", user="Which boat to the islands?", assistant="The morning one.")
        self.mac.put("message", fx.message_row(ME, "C2", "M4", "assistant", "The morning one.", previous="M3")
                     | {"is_delete": True}, ME)
        self.assertIsNone(self.records.load(ME, "conversation", "M3"))
        records = self.mac.records(unanswered=True)
        self.assertIsNone(records.load(ME, "conversation", "M1"), "answered")
        self.assertFalse(records.exists(ME, "conversation", "M1"))
        self.assertEqual(records.load(ME, "conversation", "M3").text, "User: Which boat to the islands?\nAssistant: ")
        self.assertIsNone(records.load(ME, "conversation", "M3", parent="C1"))
        self.assertEqual([doc.key for doc in records.iter_docs(ME, "conversation")], ["M2", "M3"])
        # Another account's reply answers nothing here, and its question is not ours.
        self.mac.put("message", fx.message_row("cust-2", "C2", "M9", "assistant", "Not yours.", previous="M3"), "cust-2")
        self.assertIsNotNone(records.load(ME, "conversation", "M3"))
        self.assertIsNone(records.load("cust-2", "conversation", "M3"))

    def test_what_the_mac_does_not_index(self):
        """hosts/mac/search.py _message_doc and _with_scope: a test run's row, a deleted row, and the messages of
        a deleted or archived conversation."""
        self.exchange("C1", "M1", "M2")
        self.message("C1", "M3", "A reply of a test run, long enough.", role="assistant", prev="M1", testRun=True)
        self.message("C1", "M4", "A deleted reply, also long enough.", role="assistant", prev="M1", deletedAt=AT)
        self.assertIsNone(self.records.load(ME, "conversation", "M3"))
        self.assertIsNone(self.records.load(ME, "conversation", "M4"))
        for n, flag in enumerate(("is_delete", "deletedAt", "archivedAt", "archived")):
            with self.subTest(flag=flag):
                self.exchange(f"D{n}", f"D{n}-1", f"D{n}-2", **{flag: True if flag in ("is_delete", "archived") else AT})
                self.assertIsNone(self.records.load(ME, "conversation", f"D{n}-2"))
        self.message("C-none", "M9", "A reply whose conversation has no row here.", role="assistant")
        self.assertIsNone(self.records.load(ME, "conversation", "M9"))

    def test_the_scope_is_the_conversations_space(self):
        self.exchange("C2", "M1", "M2", space="build")
        self.assertEqual(self.records.load(ME, "conversation", "M2").scope, "build")

    def test_a_row_without_updated_at_takes_the_stores_write_time(self):
        self.conversation("C1")
        self.mac.put("message", {"messageId": "M1", "conversationId": "C1", "text": "Where should we go in May?",
                                 "role": "user", "createdAt": AT, "previousMessageId": ""}, ME, updated_at=1_797_000_000_111)
        self.mac.put("message", {"messageId": "M2", "conversationId": "C1", "text": "Lisbon is warm and quiet in May.",
                                 "role": "assistant", "createdAt": AT, "previousMessageId": "M1"}, ME,
                     updated_at=1_797_000_000_222)
        self.assertEqual(self.records.load(ME, "conversation", "M2").version, 1_797_000_000_222)


class ItemsTest(_Mac):
    def test_a_memory(self):
        self.mac.put("memory", {"memoryId": "MEM#1", "text": "Prefers window seats", "kind": "CORE", "category": "travel",
                                "createdAt": AT, "updatedAt": fx.UPDATED, "version": 4, "placements": {"PROFILE": "CORE"}}, ME)
        self.mac.put("memory", {"memoryId": "MEMUSE#1#2026#M1", "text": "a usage row"}, ME)
        self.mac.put("memory", {"memoryId": "MEM#2", "text": "forgotten", "deletedAt": AT}, ME)
        self.assertEqual(self.records.load(ME, "memory", "MEM#1"), Doc(
            partition=ME, kind="memory", key="MEM#1", text="Prefers window seats", version=4, created_at=AT,
            meta={"memoryId": "MEM#1", "title": "[memory] travel", "client": "memory"}))
        self.assertIsNone(self.records.load(ME, "memory", "MEMUSE#1#2026#M1"))
        self.assertIsNone(self.records.load(ME, "memory", "MEM#2"))
        self.assertEqual(list(self.records.iter_keys(ME, "memory")), [("MEM#1", 4)])

    def test_the_latest_version_of_an_instruction_composed_as_the_cloud_does(self):
        """hosts/mac/search.py Indexer._latest picks the row; InstructionProcessor.get_text_to_encode composes."""
        self.mac.put("instruction", {"instructionKey": "I1#1", "instructionId": "I1", "version": 1, "name": "Old",
                                     "instructions": "speak like a pirate"}, ME)
        self.mac.put("instruction", {"instructionKey": "I1#2", "instructionId": "I1", "version": 2, "name": "Haiku",
                                     "instructions": "answer in haiku", "category": "Writing", "tags": ["poetry", "short"],
                                     "createdAt": AT}, ME)
        self.assertEqual(self.records.load(ME, "instruction", "I1"), Doc(
            partition=ME, kind="instruction", key="I1", text="Haiku\nWriting\npoetry, short\n\nanswer in haiku",
            version=2, created_at=AT,
            meta={"instructionId": "I1", "title": "Haiku", "client": "instruction", "category": "Writing"}))
        self.assertTrue(self.records.exists(ME, "instruction", "I1", 2))
        self.assertFalse(self.records.exists(ME, "instruction", "I1", 1))

    def test_an_older_version_stands_when_the_newest_is_deleted(self):
        """hosts/mac/search.py Indexer._row_gone."""
        self.mac.put("instruction", {"instructionKey": "I1#1", "instructionId": "I1", "version": 1, "name": "Old",
                                     "instructions": "speak like a pirate"}, ME)
        self.mac.put("instruction", {"instructionKey": "I1#2", "instructionId": "I1", "version": 2, "name": "New",
                                     "instructions": "answer in haiku", "deletedAt": AT}, ME)
        self.assertEqual(self.records.load(ME, "instruction", "I1").version, 1)

    def test_ids_that_start_alike_are_different_items(self):
        for item_id, name in (("I1", "One"), ("I10", "Ten"), ("I1-b", "One b")):
            self.mac.put("instruction", {"instructionId": item_id, "version": 1, "name": name, "instructions": "be kind"}, ME)
        self.assertEqual([self.records.load(ME, "instruction", i).text for i in ("I1", "I10", "I1-b")],
                         ["One\n\nbe kind", "Ten\n\nbe kind", "One b\n\nbe kind"])
        self.assertIsNone(self.records.load(ME, "instruction", "I"))
        self.assertIsNone(self.records.load(ME, "instruction", "I1#0000000001"))

    def test_one_items_load_reads_only_its_own_versions(self):
        for n in range(20):
            self.mac.put("part", {"partId": f"P{n}", "version": 1, "name": "Tone", "text": "Be warm"}, ME)
        seen = []
        conn = self.mac.db.conn()
        conn.set_trace_callback(seen.append)
        self.addCleanup(conn.set_trace_callback, None)
        self.assertEqual(self.records.load(ME, "part", "P7").key, "P7")
        self.assertEqual(len(self.records.hydrate([ME], [fx.hit(ME, "part", "P7"), fx.hit(ME, "part", "P7")])), 2)
        self.assertEqual(len(seen), 4)
        self.assertTrue(all("pk >= 'P7#' AND pk < 'P7$'" in statement for statement in seen), seen)

    def test_a_rows_snapshot_and_its_bare_id_are_read_as_the_mac_reads_them(self):
        """hosts/mac/search.py _body and _instruction_doc."""
        self.mac.put("instruction", {"instructionKey": "I7#3", "id": "I7", "version": 1,
                                     "snapshot": {"name": "Snap", "text": "from the snapshot", "version": 3}}, ME)
        doc = self.records.load(ME, "instruction", "I7")
        self.assertEqual((doc.text, doc.version), ("Snap\n\nfrom the snapshot", 3))

    def test_a_part_from_either_of_its_tables(self):
        self.mac.put("part", {"partKey": "P1#0000000001", "partId": "P1", "version": 1, "name": "Tone",
                              "text": "Be formal"}, ME)
        self.mac.put("part", {"partKey": "P1#0000000002", "partId": "P1", "version": 2, "name": "Tone",
                              "text": "Be warm and brief", "createdAt": AT}, ME)
        self.mac.put("part", {"partKey": "P2#0000000001", "partId": "P2", "version": 1, "name": "", "text": "Cite sources"},
                     ME, table="CustomerParts")
        self.assertEqual(self.records.load(ME, "part", "P1"), Doc(
            partition=ME, kind="part", key="P1", text="Tone\n\nBe warm and brief", version=2, created_at=AT,
            meta={"partId": "P1", "title": "Tone", "client": "part"}))
        self.assertEqual(self.records.load(ME, "part", "P2").text, "Cite sources")
        self.assertEqual(sorted(self.records.iter_keys(ME, "part")), [("P1", 2), ("P2", 1)])

    def test_an_item_held_for_another_creator_is_the_accounts_to_index(self):
        self.mac.put("instruction", {"instructionKey": "INS-theirs#3", "instructionId": "INS-theirs", "version": 3,
                                     "creator": "CU-someone", "role": "VIEW", "name": "Shared", "instructions": "be kind"}, ME)
        self.assertEqual(self.records.load(ME, "instruction", "INS-theirs").text, "Shared\n\nbe kind")
        self.assertIsNone(self.records.load("CU-someone", "instruction", "INS-theirs"))


class HydrateTest(_Mac):
    def test_conversation_hits_as_the_macs_search_shows_them(self):
        """hosts/mac/routes/search.py _conversation_visible and LocalSearchPort.knowledge: dropped when the
        conversation's row is gone, deleted or of another space; the title is the row's."""
        self.exchange("C1", "M1", "M2", title="Trip")
        self.exchange("C2", "M3", "M4", space="build", title="Parser")
        self.exchange("C3", "M5", "M6", archived=True)
        self.exchange("C4", "M7", "M8", account=OTHER)
        hits = [fx.hit(ME, "conversation", "M4", parent="C2", scope="chat"),
                fx.hit(ME, "conversation", "M2", parent="C1", scope="chat", text="Lisbon is warm"),
                fx.hit(ME, "conversation", "M6", parent="C3", scope="chat"),
                fx.hit(ME, "conversation", "M8", parent="C4", scope="chat"),
                fx.hit(ME, "conversation", "M-gone", parent="C-gone"),
                fx.hit(ME, "conversation", "M4", scope="build"),
                fx.hit(ME, "conversation", "M-unknown")]
        items = self.records.hydrate([ME], hits)
        self.assertEqual([(i.key, i.title, i.snippet) for i in items],
                         [("M2", "Trip", "Lisbon is warm"), ("M4", "Parser", "a matching chunk")])
        self.assertEqual(items[1].meta, {"conversationId": "C2", "messageId": "M4"})

    def test_the_other_kinds(self):
        """hosts/mac/routes/search.py unified and _ranked: a memory's title is its text and its snippet its
        category or kind; an instruction or part hit is the latest row of an item the account holds."""
        tags = self.one_of_each(ME, "a")
        self.mac.put("memory", {"memoryId": "MEM#t", "text": "Prefers window seats", "kind": "CORE", "category": "travel"},
                     ME)
        hits = [fx.hit(ME, "memory", "MEM#t"), fx.hit(ME, "memory", "MEM#gone"), fx.hit(ME, "memory", tags["memory"][0]),
                fx.hit(ME, "instruction", tags["instruction"][0]), fx.hit(ME, "instruction", "I-gone"),
                fx.hit(ME, "part", tags["part"][0]), fx.hit(ME, "turn", "t1")]
        items = self.records.hydrate([ME], hits)
        self.assertEqual([(i.kind, i.key, i.title, i.snippet) for i in items], [
            ("memory", "MEM#t", "Prefers window seats", "travel"),
            ("memory", "MEM#a", "Prefers the train", "core"),
            ("instruction", "I-a", "Pirate", "a matching chunk"),
            ("part", "P-a", "Tone", "a matching chunk")])
        with_turns = self.mac.records(passthrough_kinds=["turn"])
        self.assertEqual([i.key for i in with_turns.hydrate([ME], hits)][-1], "t1")


class IsolationTest(_Mac):
    def test_another_accounts_item_is_never_returned_even_by_its_key(self):
        mine, theirs = self.one_of_each(ME, "mine"), self.one_of_each(OTHER, "theirs")
        for kind in KINDS:
            key, parent = theirs[kind]
            with self.subTest(kind=kind, call="load"):
                self.assertIsNone(self.records.load(ME, kind, key))
                self.assertIsNone(self.records.load(ME, kind, key, parent=parent))
                self.assertIsNotNone(self.records.load(OTHER, kind, key))
            with self.subTest(kind=kind, call="exists"):
                self.assertFalse(self.records.exists(ME, kind, key))
                self.assertTrue(self.records.exists(OTHER, kind, key))
            with self.subTest(kind=kind, call="hydrate"):
                as_mine, as_theirs = fx.hit(ME, kind, key, parent=parent), fx.hit(OTHER, kind, key, parent=parent)
                self.assertEqual(self.records.hydrate([ME], [as_mine]), [])
                self.assertEqual(self.records.hydrate([ME], [as_theirs]), [])
                self.assertEqual(len(self.records.hydrate([OTHER], [as_theirs])), 1)
                own = fx.hit(ME, kind, mine[kind][0], parent=mine[kind][1])
                self.assertEqual([i.key for i in self.records.hydrate([ME], [as_theirs, own, as_mine])], [mine[kind][0]])
            with self.subTest(kind=kind, call="iter_keys"):
                self.assertEqual([k for k, _ in self.records.iter_keys(ME, kind)], [mine[kind][0]])

    def test_a_reply_is_not_joined_to_another_accounts_rows(self):
        self.conversation("C1", OTHER)
        self.message("C1", "M1", "Their question, which is not mine to read.", OTHER)
        self.message("C1", "M2", "My reply row, in a conversation that is theirs.", ME, role="assistant", prev="M1")
        self.assertIsNone(self.records.load(ME, "conversation", "M2"))
        self.conversation("C1", ME)
        self.assertEqual(self.records.load(ME, "conversation", "M2").text,
                         "User: \nAssistant: My reply row, in a conversation that is theirs.")


class StoreTest(_Mac):
    def test_it_never_writes(self):
        mine = self.one_of_each(ME, "a")
        conn = self.mac.db.conn()
        before = conn.total_changes
        for kind in KINDS:
            key, parent = mine[kind]
            self.records.load(ME, kind, key)
            self.records.exists(ME, kind, key)
            self.records.hydrate([ME], [fx.hit(ME, kind, key, parent=parent)])
            list(self.records.iter_keys(ME, kind))
        self.assertEqual(conn.total_changes, before)

    def test_a_row_no_document_can_be_made_of_ends_it_or_is_told_and_passed_over(self):
        for n in (1, 2, 3):
            self.mac.put("memory", {"memoryId": f"MEM#{n}", "text": f"fact {n}"}, ME)
        self.exchange("C1", "M1", "M2")
        self.exchange("C1", "M3", "M4")
        self.mac.put("memory", {"memoryId": "MEM#4", "text": "gone"}, OTHER)
        for kind, name, broken, left in (("memory", "memory_doc", "MEM#2", ["MEM#1", "MEM#3"]), ("conversation", "conversation_doc", "M2", ["M4"])):
            make = getattr(documents, name)

            def failing(partition, *rows):
                if any(isinstance(row, dict) and broken in (row.get("memoryId"), row.get("messageId")) for row in rows):
                    raise RuntimeError("odd row")
                return make(partition, *rows)

            told = []
            with self.subTest(kind), mock.patch.object(documents, name, failing):
                records = self.mac.records()
                self.assertEqual(sorted(doc.key for doc in records.iter_docs(ME, kind, failed=told.append)), left)
                self.assertEqual([str(error) for error in told], ["odd row"])
                with self.assertRaises(RuntimeError):
                    list(records.iter_docs(ME, kind))

    def test_the_rows_are_read_one_by_one_and_none_is_left_open(self):
        for n in range(50):
            self.mac.put("memory", {"memoryId": f"MEM#{n:02}", "text": f"fact {n}"}, ME)
        decoded = []
        decode = SqliteRecords._decode
        with mock.patch.object(SqliteRecords, "_decode", lambda records, record: decoded.append(1) or decode(records, record)):
            docs = self.records.iter_docs(ME, "memory")
            next(docs)
            self.assertEqual(len(decoded), 1)
            docs.close()
        self.mac.db.conn().execute("VACUUM")

    def test_the_hosts_own_table_and_column_names(self):
        self.mac.db.conn().execute("CREATE TABLE rows (owner TEXT, source TEXT, id TEXT, doc TEXT)")
        self.mac.db.conn().execute("INSERT INTO rows VALUES ('local', 'Memories', 'MEM#1', ?)",
                                   ('{"memoryId": "MEM#1", "text": "Prefers the train"}',))
        tables = SqliteTables(items="rows", account_column="owner", table_column="source", key_column="id",
                              body_column="doc", updated_column=None, memories="Memories")
        self.assertEqual(SqliteRecords(self.mac.db, tables=tables).load(ME, "memory", "MEM#1").text, "Prefers the train")

    def test_a_name_that_is_not_an_identifier_is_refused(self):
        for field in ("items", "account_column", "table_column", "key_column", "body_column", "updated_column"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                SqliteRecords(self.mac.db, tables=SqliteTables(**{field: "items; DROP TABLE items"}))

    def test_the_macs_names_are_the_defaults(self):
        """hosts/mac/db.py migration 1 (items) and hosts/mac/search.py _SOURCES."""
        tables = SqliteTables()
        self.assertEqual((tables.items, tables.account_column, tables.table_column, tables.key_column, tables.body_column,
                          tables.updated_column), ("items", "account_id", "tbl", "pk", "body", "updated_at"))
        self.assertEqual((tables.conversations, tables.messages, tables.memories, tables.instructions, tables.parts),
                         ("Conversation", "Message", "CustomerMemory", ("Instructions",), ("Parts", "CustomerParts")))

    def test_only_the_kinds_it_serves_and_every_call_counted(self):
        mine = self.one_of_each(ME, "a")
        memories_only = self.mac.records(kinds=["memory"])
        self.assertIsNotNone(memories_only.load(ME, "memory", mine["memory"][0]))
        self.assertIsNone(memories_only.load(ME, "part", mine["part"][0]))
        self.assertEqual(memories_only.hydrate([ME], [fx.hit(ME, "part", mine["part"][0])]), [])
        self.assertEqual(list(memories_only.iter_keys(ME, "part")), [])
        with self.assertRaises(ValueError):
            self.mac.records(kinds=["turn"])
        for operation, calls in (("load", 2), ("hydrate", 1), ("iter", 1)):
            self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="sqlite_records", operation=operation), calls)

    def test_unusable_arguments_read_nothing(self):
        for partition, kind, key in (("", "memory", "MEM#1"), (ME, "memory", ""), (ME, "email", "E1"), (None, "memory", "MEM#1")):
            self.assertIsNone(self.records.load(partition, kind, key))
            self.assertEqual(self.records.exists(partition, kind, key), kind == "email")
        self.assertEqual(self.records.hydrate([], [fx.hit(ME, "memory", "MEM#1")]), [])


if __name__ == "__main__":
    unittest.main()
