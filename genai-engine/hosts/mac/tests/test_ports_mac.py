"""The Mac's ports in-process: the SQLite file, storage and partitions,
blobs and the gateway's chat models (UA-597)."""
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
from unittest import mock

from hosts.mac import cleanup, db
from hosts.mac.blobs import FolderBlobs, UnsafeKey
from hosts.mac.db import index_due
from hosts.mac.storage import SqliteStorage
from ports.blobs import BlobNotFound


class _Folder(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="engu")
        self.addCleanup(shutil.rmtree, self.dir, True)

class DatabaseTest(_Folder):
    def test_migrate_is_idempotent_private_and_refuses_a_newer_schema(self):
        path = os.path.join(self.dir, "engine.sqlite")
        self.assertEqual(db.migrate(path), 0)
        self.assertEqual(db.migrate(path), db.SCHEMA_VERSION)
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        conn = sqlite3.connect(path)
        conn.execute("UPDATE engine_meta SET value = ? WHERE key = 'schema_version'", (str(db.SCHEMA_VERSION + 1),))
        conn.commit()
        conn.close()
        with self.assertRaises(db.SchemaTooNew):
            db.migrate(path)

    def test_what_the_vector_push_kept_goes_with_the_update(self):
        path = os.path.join(self.dir, "engine.sqlite")
        with mock.patch.object(db, "MIGRATIONS", db.MIGRATIONS[:8]), mock.patch.object(db, "SCHEMA_VERSION", 8):
            db.migrate(path)
        conn = sqlite3.connect(path)
        conn.execute("INSERT INTO vector_deletes VALUES ('cust-1', 'M1')")
        conn.executemany("INSERT INTO engine_meta VALUES (?, ?)", [("account_embedding_model:cust-1", "voyage/voyage-4"), ("kept", "1")])
        conn.commit()
        self.assertEqual(db.migrate(path), 8)
        self.assertEqual(conn.execute("SELECT name FROM sqlite_master WHERE name = 'vector_deletes'").fetchall(), [])
        self.assertEqual([r[0] for r in conn.execute("SELECT key FROM engine_meta ORDER BY key")], ["kept", "schema_version"])
        conn.close()

    def test_every_data_table_has_account_id(self):
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        conn = sqlite3.connect(path)
        for table in db.ACCOUNT_TABLES:
            self.assertIn("account_id", [r[1] for r in conn.execute(f"PRAGMA table_info({table})")])


class EraseTest(unittest.IsolatedAsyncioTestCase):
    """What was deleted leaves the file too (cleanup.erase): the route's part is test_partitions'."""
    WORD = "quittenmus"

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="engu")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.path = os.path.join(self.dir, "engine.sqlite")
        waits = mock.patch.object(db, "BUSY_TIMEOUT_MS", 200)
        waits.start()
        self.addCleanup(waits.stop)
        db.migrate(self.path)
        self.database = db.Database(self.path)
        self.addCleanup(self.database.close)
        self.store = SqliteStorage(self.database)
        patched = mock.patch.object(cleanup, "_database", lambda: self.database)
        patched.start()
        self.addCleanup(patched.stop)

    def in_the_files(self) -> list[str]:
        found = []
        for name in sorted(os.listdir(self.dir)):
            with open(os.path.join(self.dir, name), "rb") as f:
                if self.WORD.encode() in f.read():
                    found.append(name)
        return found

    async def test_an_erase_that_something_held_up_is_due_until_it_is_done(self):
        from hosts.mac import use_mac_bindings

        use_mac_bindings()
        import durable_runtime

        for n in range(50):
            self.store.put_item("cust-1", "Message", {"messageId": f"M{n}", "text": f"{self.WORD} " * 100})
        self.store.remove_partition("cust-1", delete_workflows=lambda ids: None)
        due = self.database.meta(db.ERASE_DUE)
        self.assertTrue(due)
        other = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(other.close)

        async def runs(n):
            return n

        # A write that takes long, and a read of the file as it was before.
        for held_by in ("BEGIN IMMEDIATE", "BEGIN"):
            other.execute(held_by)
            other.execute("SELECT COUNT(*) FROM items").fetchone()
            with self.assertLogs(cleanup.logger, "WARNING"):
                self.assertFalse(await cleanup.erase())
            other.execute("ROLLBACK")
            self.assertEqual((bool(self.in_the_files()), self.database.meta(db.ERASE_DUE)), (True, due), held_by)
            if held_by == "BEGIN IMMEDIATE":
                # Nor while a run is at it.
                with mock.patch.object(durable_runtime, "pending_runs", lambda: runs(1)):
                    self.assertEqual(await cleanup.maintain(3600), {"vacuumed": False})
                self.assertEqual((bool(self.in_the_files()), self.database.meta(db.ERASE_DUE)), (True, due))
        with mock.patch.object(durable_runtime, "pending_runs", lambda: runs(0)):
            self.assertEqual(await cleanup.maintain(3600), {"vacuumed": True})
        self.assertEqual((self.in_the_files(), self.database.meta(db.ERASE_DUE)), ([], None))

    async def test_what_is_noted_about_an_account_beside_its_rows_goes_with_them(self):
        from hosts.mac.sync.keys import META_AGAIN, META_SINCE
        from hosts.mac.sync.settings import META_CONNECTOR_KEYS

        noted = (META_SINCE, META_AGAIN, META_CONNECTOR_KEYS)
        for partition in ("cust-1", "cust-2"):
            for key in noted:
                self.database.set_meta(key.format(partition=partition), "x")
        self.store.remove_partition("cust-1", delete_workflows=lambda ids: None)
        left = [r[0] for r in self.database.conn().execute("SELECT key FROM engine_meta WHERE key LIKE '%cust-%'")]
        self.assertEqual(sorted(left), sorted(key.format(partition="cust-2") for key in noted))

    async def test_a_removal_that_comes_while_the_file_is_written_anew_is_still_due(self):
        self.store.put_item("cust-1", "Message", {"messageId": "M1", "text": "x"})
        self.store.put_item("cust-2", "Message", {"messageId": "M2", "text": "x"})
        self.store.remove_partition("cust-1", delete_workflows=lambda ids: None)
        forget = self.database.forget_meta

        def after_another(*args):
            self.store.remove_partition("cust-2", delete_workflows=lambda ids: None)
            forget(*args)

        with mock.patch.object(self.database, "forget_meta", after_another):
            self.assertTrue(await cleanup.erase())
        self.assertTrue(self.database.meta(db.ERASE_DUE))
        self.assertTrue(await cleanup.erase())
        self.assertIsNone(self.database.meta(db.ERASE_DUE))


class StorageTest(_Folder):
    def setUp(self):
        super().setUp()
        path = os.path.join(self.dir, "engine.sqlite")
        db.migrate(path)
        self.database = db.Database(path)
        self.addCleanup(self.database.close)
        self.store = SqliteStorage(self.database)

    def test_items_by_partition(self):
        self.store.put_item("local", "Conversation", {"conversationId": "C1", "title": "a"})
        self.assertEqual(self.store.get_item("local", "Conversation", {"conversationId": "C1"})["customerId"], "local")
        self.assertIsNone(self.store.get_item("cust-1", "Conversation", {"conversationId": "C1"}))
        self.assertEqual(self.store.update_item("local", "Conversation", {"conversationId": "C1"}, {"title": "b"})["title"], "b")
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#2", "text": "x"})
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "y"})
        self.store.put_item("local", "CustomerMemory", {"memoryId": "OTHER#1"})
        self.assertEqual([m["memoryId"] for m in self.store.memories("local")], ["MEM#1", "MEM#2"])
        with self.assertRaises(ValueError):
            self.store.put_item("local", "CustomerVendorApiKeys", {"vendor": "openai"})

    def test_memory_usage_counts_once_per_reply(self):
        self.store.put_item("local", "CustomerMemory", {"memoryId": "MEM#1", "text": "y"})
        context = {"turn_started_at": "t1", "response_message_id": "R1", "conversation_id": "C"}
        self.store.record_memory_usage("local", context, [("MEM#1", "core")])
        self.store.record_memory_usage("local", context, [("MEM#1", "core")])
        self.assertEqual(self.store.get_item("local", "CustomerMemory", {"memoryId": "MEM#1"})["hitCount"], 1)

    def test_the_seeded_reference_gives_every_partition_the_default_chat_agent(self):
        import reference
        from items import agents

        self.assertIsNone(self.store.default_graph("local"))
        reference.seed(self.store)
        record, nodes = self.store.default_graph("local")
        self.assertEqual((record["graphId"], record["customerId"], record["isDefault"]),
                         (agents.seeded_id("GRP", "system-agent", "chat"), "System", True))
        self.assertEqual([n["nodeType"] for n in nodes], ["MEMORY", "RESPONSE_GENERATOR", "TOOL_EXECUTOR"])
        self.assertEqual(self.store.default_graph("cust-1")[0]["graphId"], record["graphId"])

    def test_default_graph_and_lineage_and_visibility(self):
        self.assertIsNone(self.store.default_graph("local"))
        self.store.put_item("System", "CustomerGraphs", {"graphId": "GS", "isDefault": True, "nodes": [{"nodeId": "n"}]})
        self.assertEqual(self.store.default_graph("local")[0]["graphId"], "GS")
        self.store.put_item("local", "CustomerGraphs", {"graphId": "GC", "isDefault": True,
                                                         "nodes": [{"nodeId": "c", "nodeType": "CODING_AGENT"}]})
        self.assertEqual(self.store.default_graph("local")[0]["graphId"], "GS")
        from ports import partition

        with partition.use("local"):
            self.assertEqual(self.store.graph_by_id("GC")[1][0]["nodeId"], "c")
        with partition.use("cust-1"):
            self.assertIsNone(self.store.graph_by_id("GC"))
            self.assertEqual(self.store.graph_by_id("GS")[0]["graphId"], "GS")
        self.store.put_item("local", "Conversation", {"conversationId": "C2", "parentConversationId": "C1", "title": "t"})
        self.store.put_item("local", "Conversation", {"conversationId": "C1"})
        self.assertEqual(self.store.conversation_lineage("local", "C2"), ["C2", "C1"])
        hits = [{"text": "a", "data_type": "conversation", "item_id": "C2"},
                {"text": "b", "data_type": "conversation", "item_id": "GONE"},
                {"text": "c", "data_type": "notes", "item_id": "N1"},
                {"text": "d", "data_type": "instructions", "item_id": "INS-1"}]
        self.store.put_item("local", "CustomerNotes", {"noteKey": "N1"})
        kept = self.store.visible_results("local", hits)
        self.assertEqual([h["text"] for h in kept], ["a", "c"])
        self.assertEqual(kept[0]["conversation_title"], "t")

    def test_a_mac_run_server_is_a_tool_record_of_its_own_partition(self):
        from graph.customer_tools import build_tools

        self.store.put_item("local", "CustomerLocalMcpServers", {"serverId": "lms_1", "name": "files", "tools": [{"name": "read_file"}]})
        self.store.put_item("cust-1", "CustomerLocalMcpServers", {"serverId": "lms_2", "name": "notes", "tools": [{"name": "read_note"}]})
        [record] = self.store.tool_records("local")
        [tool] = build_tools(record).values()
        self.assertEqual((tool.name, tool.server_id, tool.asks_before_use), ("files_read_file", "lms_1", True))
        self.assertEqual([r["serverId"] for r in self.store.tool_records("cust-1")], ["lms_2"])

    def test_attach_moves_this_macs_rows_and_remove_deletes_an_account(self):
        self.store.put_item("local", "Conversation", {"conversationId": "C1"})
        self.store.put_item("cust-1", "Conversation", {"conversationId": "C1", "title": "cloud"})
        self.database.conn().execute("INSERT INTO runs (run_id, account_id) VALUES ('r1', 'local')")
        self.database.conn().execute("INSERT INTO run_events (run_id, seq, event, account_id) VALUES ('r1', 1, '{}', 'local')")
        told = []
        self.store.add_partition_listener(lambda partition: told.append((partition, index_due(self.database))))
        moved = self.store.attach_partition("local", "cust-1")
        self.assertEqual(moved["runs"], 1)
        self.assertEqual(self.store.get_item("cust-1", "Conversation", {"conversationId": "C1"})["customerId"], "cust-1")
        self.assertIsNone(self.store.get_item("local", "Conversation", {"conversationId": "C1"}))
        removed = self.store.remove_partition("cust-1", delete_workflows=lambda ids: None)
        self.assertEqual(removed["run_events"], 1)
        conn = self.database.conn()
        for table in ("items", "runs", "run_events"):
            self.assertEqual(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)
        self.assertEqual(told, [("local", ["local"]), ("cust-1", ["cust-1", "local"])], "after the rows, and it stays due until it is done")

class BlobsTest(_Folder):
    def test_write_read_range_list_delete(self):
        blobs = FolderBlobs(os.path.join(self.dir, "blobs"))
        blobs.write("local/C1/a.png", b"0123456789", "image/png")
        self.assertEqual(blobs.size("local/C1/a.png"), 10)
        self.assertEqual(blobs.read("local/C1/a.png", 2, 4), b"234")
        self.assertEqual(blobs.list("local/"), ["local/C1/a.png"])
        self.assertEqual(os.stat(blobs.path("local/C1/a.png")).st_mode & 0o777, 0o600)
        blobs.delete("local/C1/a.png")
        self.assertIsNone(blobs.size("local/C1/a.png"))
        with self.assertRaises(BlobNotFound):
            blobs.read("local/C1/a.png")

    def test_traversal_is_refused(self):
        blobs = FolderBlobs(os.path.join(self.dir, "blobs"))
        os.symlink("/etc", os.path.join(blobs.root, "out"))
        for key in ("../x", "/etc/passwd", "a//b", "a/./b", "a\\b", "out/passwd", "", "a/\x00"):
            with self.assertRaises(UnsafeKey, msg=key):
                blobs.path(key)


class GatewayModelsTest(unittest.TestCase):
    def setUp(self):
        import ports
        from hosts.mac.gateway import MacGateway
        from hosts.mac.hostclient import HostSocket

        ports.install("gateway", MacGateway(HostSocket("/tmp/none.sock", os.urandom(32))))
        self.addCleanup(ports.reset)

    def test_each_provider_goes_to_its_gateway_route(self):
        from graph.llm_factory import get_llm
        from graph.gateway_llm import VendorNotOnGateway

        openai = get_llm("openai", {"openai_api_key": "gateway"}, "gpt-test")
        self.assertEqual(str(openai.openai_api_base), "http://engine-host/vendor/openai/v1")
        groq = get_llm("groq", {"groq_api_key": "gateway"}, "llama")
        self.assertEqual(str(groq.openai_api_base), "http://engine-host/vendor/groq/openai/v1")
        claude = get_llm("anthropic", {"anthropic_api_key": "gateway"}, "claude-test")
        self.assertEqual(claude.anthropic_api_url, "http://engine-host/vendor/anthropic")
        self.assertEqual(str(claude._client.base_url).rstrip("/"), "http://engine-host/vendor/anthropic")
        with self.assertRaises(VendorNotOnGateway):
            get_llm("openrouter", {"openrouter_api_key": "gateway"}, "x/y")


class NotWiredTest(unittest.TestCase):
    def test_cloud_only_search_paths_say_so(self):
        import importlib.util

        from graph.nodes import memory, retrieval
        from ports import NotWired

        if importlib.util.find_spec("boto3") is not None:
            self.skipTest("this tree has the cloud libraries")
        for call in (lambda: retrieval.get_milvus_client("local"), lambda: memory._milvus_client("local")):
            with self.assertRaises(NotWired) as raised:
                call()
            self.assertEqual(raised.exception.code, "ENGINE_NOT_WIRED")


if __name__ == "__main__":
    unittest.main()

if __name__ == "__main__":
    unittest.main()
