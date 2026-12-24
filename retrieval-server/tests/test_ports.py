"""
The ports (UA-595): an installed implementation answers at each seam of the
engine; with nothing installed the engine's own cloud path runs, unchanged.
"""
import unittest
from unittest.mock import MagicMock, patch

import ports
from graph import credentials, customer_tools, for_each, graph_loader, helper_loader, instruction_loader
from graph import tool_credentials, visibility
from graph.nodes import memory as memory_mod
from ports import durability
from ports.blobs import BlobNotFound
from ports.cloud.blobs import S3Blobs
from ports.cloud.storage import CloudStorage


class _Store:
    def __init__(self):
        self.calls = []

    def __getattr__(self, name):
        def call(*args):
            self.calls.append((name, args))
            return {"default_graph": None, "graph_by_id": ({"graphId": "G"}, []),
                    "instruction_text": "persona", "memories": [{"memoryId": "MEM#1"}],
                    "tool_records": [{"toolId": "a", "status": "active"}, {"toolId": "b", "status": "draft"}],
                    "helper_rows": {"H": {"helperId": "H"}}, "conversation_lineage": ["C", "P"],
                    "visible_results": [{"text": "kept"}], "record_memory_usage": None}[name]
        return call


class _Creds:
    def llm(self, account_id, provider, platform_key_id=None):
        return {"gateway": provider}

    def api_key(self, account_id, provider):
        return "gateway"

    def tools(self, account_id, refs):
        return {ref: {} for ref in refs}

    def has_key(self, account_id, provider):
        return provider == "openai"


class RegistryTest(unittest.TestCase):
    def tearDown(self):
        ports.reset()

    def test_install_and_uninstall(self):
        self.assertIsNone(ports.installed("storage"))
        store = object()
        ports.install("storage", store)
        self.assertIs(ports.installed("storage"), store)
        ports.uninstall("storage")
        self.assertIsNone(ports.installed("storage"))

    def test_an_unknown_port_is_refused(self):
        with self.assertRaises(ValueError):
            ports.install("keys", object())

    def test_no_durability_binding_means_no_dbos(self):
        self.assertTrue(durability.binding("durable_runtime"))
        self.assertIsNone(durability.binding("no_such_binding_module"))


class StorageSeamTest(unittest.TestCase):
    def setUp(self):
        self.store = _Store()
        ports.install("storage", self.store)
        customer_tools.invalidate("A")
        self.addCleanup(ports.reset)

    def test_the_loaders_read_through_the_installed_store(self):
        with patch.object(graph_loader, "_get_dynamodb", side_effect=AssertionError("no DynamoDB")):
            self.assertIsNone(graph_loader.get_default_graph_and_nodes("A"))
            self.assertEqual(graph_loader.get_graph_and_nodes_by_id("G")[0]["graphId"], "G")
        with patch.object(instruction_loader, "_get_dynamodb", side_effect=AssertionError("no DynamoDB")):
            self.assertEqual(instruction_loader.get_instruction_text("I", "3"), "persona")
        with patch.object(customer_tools, "_get_dynamodb", side_effect=AssertionError("no DynamoDB")):
            self.assertEqual([r["toolId"] for r in customer_tools.records_for("A")], ["a"])
        with patch.object(helper_loader, "_get_dynamodb", side_effect=AssertionError("no DynamoDB")):
            self.assertEqual(list(helper_loader._rows("A", ["H", "H"])), ["H"])
        with patch.object(memory_mod, "_get_dynamodb", side_effect=AssertionError("no DynamoDB")):
            self.assertEqual(memory_mod._load_memories("A"), [{"memoryId": "MEM#1"}])
            memory_mod._write_usage("A", {"turn_started_at": "t"}, [("MEM#1", "core")], "test")
        with patch.object(visibility, "_resource", side_effect=AssertionError("no DynamoDB")):
            self.assertEqual(visibility.conversation_lineage("A", "C"), ["C", "P"])
            self.assertEqual(visibility.visible_results("A", [{"text": "x", "data_type": "notes"}]),
                             [{"text": "kept"}])
        names = [name for name, _ in self.store.calls]
        self.assertEqual(names, ["default_graph", "graph_by_id", "instruction_text", "tool_records",
                                 "helper_rows", "memories", "record_memory_usage", "conversation_lineage",
                                 "visible_results"])
        self.assertEqual(self.store.calls[2], ("instruction_text", ("I", 3)))
        self.assertEqual(self.store.calls[4], ("helper_rows", ("A", ["H"])))

    def test_nothing_installed_runs_the_cloud_path(self):
        ports.reset()
        db = MagicMock()
        db.Table.return_value.query.return_value = {"Items": [{"memoryId": "MEM#2"}]}
        with patch.object(memory_mod, "_get_dynamodb", return_value=db):
            self.assertEqual(memory_mod._load_memories("A"), [{"memoryId": "MEM#2"}])
        self.assertEqual(self.store.calls, [])


class CredentialsSeamTest(unittest.TestCase):
    def setUp(self):
        ports.install("credentials", _Creds())
        self.addCleanup(ports.reset)

    def test_every_resolver_asks_the_installed_port(self):
        with patch.object(credentials, "_shared_clients", side_effect=AssertionError("no DynamoDB")):
            self.assertEqual(credentials.credentials_for({"customer_id": "A", "llm_provider": "anthropic"}),
                             {"gateway": "anthropic"})
            self.assertEqual(credentials.resolve_api_key("openai", "A", None, source="test"), "gateway")
        with patch.object(tool_credentials, "make_resolver", side_effect=AssertionError("no DynamoDB")):
            self.assertEqual(tool_credentials.resolve_tool_credentials("A", ["GITHUB"]), {"GITHUB": {}})
            self.assertEqual(tool_credentials.resolve_tool_credentials_and_settings("A", ["GITHUB"]),
                             ({"GITHUB": {}}, {}))
        self.assertTrue(for_each._has_key("A", "openai"))
        self.assertFalse(for_each._has_key("A", "anthropic"))


class _Table:
    def __init__(self):
        self.rows = {}

    def put_item(self, Item):
        self.rows[(Item["customerId"], Item["conversationId"])] = dict(Item)

    def get_item(self, Key, ConsistentRead):
        row = self.rows.get((Key["customerId"], Key["conversationId"]))
        return {"Item": row} if row else {}

    def update_item(self, Key, UpdateExpression, ExpressionAttributeNames, ExpressionAttributeValues, ReturnValues):
        row = self.rows[(Key["customerId"], Key["conversationId"])]
        for i, name in enumerate(ExpressionAttributeNames.values()):
            row[name] = ExpressionAttributeValues[f":v{i}"]
        return {"Attributes": row}

    def delete_item(self, Key):
        self.rows.pop((Key["customerId"], Key["conversationId"]), None)


class CloudStorageItemsTest(unittest.TestCase):
    def test_items_are_kept_in_the_account_partition(self):
        table = _Table()
        db = MagicMock()
        db.Table.return_value = table
        store = CloudStorage(dynamodb=db)
        store.put_item("A", "Conversation", {"conversationId": "C1", "title": "x", "customerId": "B"})
        self.assertEqual(store.get_item("A", "Conversation", {"conversationId": "C1"})["customerId"], "A")
        self.assertIsNone(store.get_item("B", "Conversation", {"conversationId": "C1"}))
        self.assertEqual(store.update_item("A", "Conversation", {"conversationId": "C1"}, {"title": "y"})["title"], "y")
        store.delete_item("A", "Conversation", {"conversationId": "C1"})
        self.assertEqual(table.rows, {})

    def test_an_unlisted_table_is_refused(self):
        with self.assertRaises(ValueError):
            CloudStorage(dynamodb=MagicMock()).get_item("A", "CustomerVendorApiKeys", {"vendor": "x"})


class S3BlobsTest(unittest.TestCase):
    def test_a_missing_object_is_blob_not_found(self):
        error = Exception("missing")
        error.response = {"Error": {"Code": "NoSuchKey"}}
        client = MagicMock()
        client.get_object.side_effect = error
        client.head_object.side_effect = error
        blobs = S3Blobs(bucket="b", client=client)
        with self.assertRaises(BlobNotFound):
            blobs.read("A/x")
        self.assertIsNone(blobs.size("A/x"))

    def test_a_range_read(self):
        client = MagicMock()
        client.get_object.return_value = {"Body": MagicMock(read=MagicMock(return_value=b"ab"))}
        self.assertEqual(S3Blobs(bucket="b", client=client).read("A/x", 2, 3), b"ab")
        client.get_object.assert_called_once_with(Bucket="b", Key="A/x", Range="bytes=2-3")


if __name__ == "__main__":
    unittest.main()
