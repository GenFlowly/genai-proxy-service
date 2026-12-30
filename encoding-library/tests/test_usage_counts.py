"""The counts the usage rollup gets from the library: every vector DB
operation under its own name (written off the caller's thread in a server,
at once in a Lambda), each embedding API call next to its tokens, and the
requests a Voyage batch job served."""
import json
import threading
import unittest
from types import SimpleNamespace
from unittest import mock

import pymilvus

from encoding_library.utils import embedding_utils, usage_tracking, vector_db, voyage_batch

OPERATIONS = (
    "search", "query", "get", "insert", "upsert", "delete",
    "create_collection", "drop_collection", "describe_collection", "has_collection",
    "list_collections", "flush", "hybrid_search",
)


class _FakeMilvusClient:
    def __init__(self, uri, token, timeout, secure):
        pass

    def __getattr__(self, name):
        return lambda *args, **kwargs: []

    def close(self):
        pass

    @staticmethod
    def create_schema(**kwargs):
        return "schema"

    @staticmethod
    def prepare_index_params():
        return "params"


class VectorDbOperationTests(unittest.TestCase):
    def setUp(self):
        vector_db._milvus_cache.clear()
        self.recorded = []
        patches = [
            mock.patch.object(pymilvus, "MilvusClient", _FakeMilvusClient),
            mock.patch.object(vector_db, "get_zilliz_credentials",
                              lambda customer_id: ("https://c.zilliz.com", "token")),
            mock.patch.object(usage_tracking, "record_vector_db_op",
                              lambda customer_id, op: self.recorded.append((customer_id, op))),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(vector_db._milvus_cache.clear)

    def test_every_operation_through_the_client_is_counted_under_its_name(self):
        client = vector_db.get_milvus_client("CU1")
        for op in OPERATIONS:
            getattr(client, op)(collection_name="c")

        self.assertEqual(self.recorded, [("CU1", op) for op in OPERATIONS])

    def test_local_calls_are_not_operations(self):
        client = vector_db.get_milvus_client("CU1")
        client.create_schema(auto_id=False)
        client.prepare_index_params()
        client.close()

        self.assertEqual(self.recorded, [])

    def test_platform_traffic_stays_out(self):
        vector_db.get_milvus_client("CU1", record_usage=False).list_collections()
        self.assertEqual(self.recorded, [])


class VectorDbWriteTests(unittest.TestCase):
    def test_a_lambda_writes_each_operation_at_once(self):
        with mock.patch.object(usage_tracking, "_IN_LAMBDA", True), \
                mock.patch.object(usage_tracking, "customer_api_usage_table") as table:
            usage_tracking.record_vector_db_op("CU1", "upsert")

        kwargs = table.update_item.call_args.kwargs
        self.assertTrue(kwargs["Key"]["usageDate"].endswith("#vector_db#milvus#upsert"))
        self.assertEqual(kwargs["ExpressionAttributeValues"][":n"], 1)
        self.assertIn("ADD opCount :n", kwargs["UpdateExpression"])

    def test_a_server_only_counts_on_the_callers_thread(self):
        with mock.patch.object(usage_tracking, "_IN_LAMBDA", False), \
                mock.patch.object(usage_tracking, "_vector_db_ops") as counter, \
                mock.patch.object(usage_tracking, "customer_api_usage_table") as table:
            usage_tracking.record_vector_db_op("CU1", "search")

        counter.add.assert_called_once_with("CU1", usage_tracking._today_iso(), "search")
        table.update_item.assert_not_called()

    def test_a_server_writes_one_update_per_customer_day_and_operation(self):
        writes = []
        counter = usage_tracking._VectorDbOpCounter(write=lambda *args: writes.append(args), interval=3600)
        for _ in range(3):
            counter.add("CU1", "2026-12-16", "describe_collection")
        counter.add("CU1", "2026-12-16", "search")
        counter.add("CU2", "2026-12-16", "search")
        counter.add("CU1", "2026-12-17", "search")
        self.assertEqual(writes, [])

        counter.flush()
        counter.flush()

        self.assertEqual(sorted(writes), [
            ("CU1", "2026-12-16", "describe_collection", 3),
            ("CU1", "2026-12-16", "search", 1),
            ("CU1", "2026-12-17", "search", 1),
            ("CU2", "2026-12-16", "search", 1),
        ])

    def test_the_background_thread_writes_without_being_asked(self):
        written = threading.Event()
        counter = usage_tracking._VectorDbOpCounter(write=lambda *args: written.set(), interval=0.05)
        counter.add("CU1", "2026-12-16", "query")
        self.assertTrue(written.wait(5))

    def test_the_write_adds_the_count(self):
        with mock.patch.object(usage_tracking, "customer_api_usage_table") as table:
            usage_tracking._write_vector_db_ops("CU1", "2026-12-16", "get", 7)

        kwargs = table.update_item.call_args.kwargs
        self.assertEqual(kwargs["Key"], {"customerId": "CU1", "usageDate": "2026-12-16#vector_db#milvus#get"})
        self.assertEqual(kwargs["ExpressionAttributeValues"][":n"], 7)

    def test_a_failed_write_is_swallowed(self):
        with mock.patch.object(usage_tracking, "customer_api_usage_table") as table:
            table.update_item.side_effect = RuntimeError("throttled")
            usage_tracking._write_vector_db_ops("CU1", "2026-12-16", "get", 1)


class FailedWriteLogTests(unittest.TestCase):
    def test_a_failed_write_is_logged_by_its_code_without_the_customer(self):
        from botocore.exceptions import ClientError

        table = mock.Mock()
        quoting = {"Error": {"Code": "ValidationException", "Message": "The row of CU-secret"}}
        table.update_item.side_effect = ClientError(quoting, "UpdateItem")
        with mock.patch.object(usage_tracking, "customer_api_usage_table", table), \
                self.assertLogs(usage_tracking.logger, "WARNING") as logs:
            usage_tracking.record_embedding_usage("CU-secret", "VOYAGE", "voyage-4", 3, 0.1)
            usage_tracking._add_cap_usage("CU-secret", "2026-12-27", 1, None)
            usage_tracking._write_vector_db_ops("CU-secret", "2026-12-27", "search", 1)
            usage_tracking.record_web_search_usage("CU-secret", "basic", 1)
        written = "\n".join(logs.output)
        self.assertEqual(5, written.count("code=ValidationException"))
        self.assertNotIn("CU-secret", written)


class EmbeddingCallTests(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.object(usage_tracking, "_IN_LAMBDA", True)
        patch.start()
        self.addCleanup(patch.stop)

    @staticmethod
    def rollup_write(table):
        writes = [c.kwargs for c in table.update_item.call_args_list if "#embedding#" in c.kwargs["Key"]["usageDate"]]
        assert len(writes) == 1, writes
        return writes[0]

    def test_the_rollup_row_gets_the_calls_beside_tokens_and_cost(self):
        with mock.patch.object(usage_tracking, "customer_api_usage_table") as table:
            usage_tracking.record_embedding_usage("CU1", "VOYAGE", "voyage-3.5", 120, 0.0001, request_count=3)

        kwargs = self.rollup_write(table)
        self.assertIn("requestCount :calls", kwargs["UpdateExpression"])
        self.assertIn("totalTokens :tokens", kwargs["UpdateExpression"])
        self.assertEqual(kwargs["ExpressionAttributeValues"][":calls"], 3)
        self.assertEqual(kwargs["ExpressionAttributeValues"][":tokens"], 120)

    def test_one_call_by_default(self):
        with mock.patch.object(usage_tracking, "customer_api_usage_table") as table:
            usage_tracking.record_embedding_usage("CU1", "VOYAGE", "voyage-3.5", 5, None)
        self.assertEqual(self.rollup_write(table)["ExpressionAttributeValues"][":calls"], 1)

    def test_voyage_counts_every_api_call_of_an_embedding(self):
        responses = [SimpleNamespace(embeddings=[[0.1]], total_tokens=n) for n in (10, 20, 30)]
        client = SimpleNamespace(embed=mock.Mock(side_effect=responses))
        encoder = SimpleNamespace(
            _client=client, model="voyage-3.5", truncation=True, output_dimension=None, batch_size=1,
            _is_context_model=lambda: False,
            _build_batches=lambda chunks: [([chunk], 1) for chunk in chunks],
        )

        vectors, tokens, calls = embedding_utils._embed_voyage_with_usage(encoder, ["a", "b", "c"])

        self.assertEqual((len(vectors), tokens, calls), (3, 60, 3))

    def test_create_embeddings_records_the_calls(self):
        encoder = embedding_utils.VoyageContextualizedEmbeddings("voyage-context-3", "key")
        with mock.patch.object(encoder, "_call_with_usage", return_value=([[[0.1], [0.2]]], 40)), \
                mock.patch.object(usage_tracking, "record_embedding_usage") as record, \
                mock.patch("encoding_library.utils.embedding_pricing.get_embedding_cost_per_mtok", return_value=None):
            embedding_utils.create_embeddings(["a", "b"], encoder, customer_id="CU1")

        record.assert_called_once_with(
            "CU1", "VOYAGE", "voyage-context-3", 40, None, request_count=1, platform_key_id=None)


class VoyageBatchTests(unittest.TestCase):
    def test_a_batch_job_counts_the_requests_it_served(self):
        lines = [
            {"custom_id": "b0c0", "response": {"status_code": 200, "body": {
                "data": [{"embedding": [0.1]}], "usage": {"total_tokens": 5}}}},
            {"custom_id": "b0c1", "response": {"status_code": 200, "body": {
                "data": [{"embedding": [0.2]}], "usage": {"total_tokens": 6}}}},
            {"custom_id": "b0c2", "response": {"status_code": 500, "body": {}}},
            {"custom_id": "b1", "response": {"status_code": 200, "body": {
                "data": [{"data": [{"index": 0, "embedding": [0.3]}, {"index": 1, "embedding": [0.4]}]}],
                "usage": {"total_tokens": 9}}}},
        ]
        content = "\n".join(json.dumps(line) for line in lines)

        vectors, tokens, requests = voyage_batch.parse_batch_results_counted(content)

        self.assertEqual((sorted(vectors), tokens, requests), (["b0c0", "b0c1", "b1c0", "b1c1"], 20, 3))
        self.assertEqual(voyage_batch.parse_batch_results(content), (vectors, tokens))


if __name__ == "__main__":
    unittest.main()
