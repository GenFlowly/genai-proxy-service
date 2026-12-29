"""PAYGO encodes: a FREE customer at a cap, or one no platform key serves,
gets nothing embedded and the record stays pending; an encode adopts a
platform key's locked model up front; Voyage batch jobs are grouped per key
(one platform key serves many PAYGO customers in one job, a BYOK customer
keeps their own) and a finished job's usage is split by customer and lands
on the key it ran on."""
import json
import os
import unittest
from datetime import datetime, timezone
from unittest import mock

os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")
os.environ.setdefault("DOCUMENTS_BUCKET", "docs")

from encoding_library.utils.embedding_utils import EmbeddingLimitReached, EmbeddingNoPlatformKey  # noqa: E402
from encoding_library.utils.paygo import LimitReached  # noqa: E402
from encoding_library.utils.vendor_keys import EmbeddingKey  # noqa: E402

from handlers import (  # noqa: E402
    accumulate_voyage_notes_lambda,
    create_and_store_lambda,
    parse_and_chunk_lambda,
    poll_voyage_batches_lambda,
)
from services import content_source  # noqa: E402
from tests.test_content_source import FakeTables  # noqa: E402

RESET = datetime(2026, 12, 17, tzinfo=timezone.utc)


def batch():
    return {
        "data_type": "NOTE", "customer_id": "CU1", "client": "react-app",
        "raw_data": {"note_key": "nk-1", "created_at": "2026-11-05T00:00:00Z"},
        "data_chunks": ["Deduct the home office"],
        "model_type": "voyage", "model_name": "voyage-3.5", "request_id": "rid-1",
    }


class StoreStopsTest(unittest.TestCase):
    def _store(self, error):
        with mock.patch.object(create_and_store_lambda, "get_milvus_client", return_value=mock.MagicMock()), \
                mock.patch.object(create_and_store_lambda, "get_embedding_model_for_customer", side_effect=error), \
                mock.patch.object(create_and_store_lambda, "create_embeddings") as embed, \
                mock.patch.object(create_and_store_lambda, "clear_pending") as cleared, \
                mock.patch.object(create_and_store_lambda, "count") as counted:
            summary = create_and_store_lambda.handler(batch(), None)
        embed.assert_not_called()
        cleared.assert_not_called()
        return summary, counted

    def test_at_a_free_cap_nothing_is_embedded_and_the_record_stays_pending(self):
        summary, counted = self._store(EmbeddingLimitReached("voyage", "daily_usd", RESET))
        self.assertEqual((summary["inserted"], summary["code"]), (0, "LIMIT_REACHED"))
        counted.assert_any_call("vector_store_skipped_total", data_type="NOTE", status="limit_reached")

    def test_no_platform_key_stops_the_same_way(self):
        summary, counted = self._store(EmbeddingNoPlatformKey("voyage"))
        self.assertEqual((summary["inserted"], summary["code"]), (0, "NO_PLATFORM_KEY"))
        counted.assert_any_call("vector_store_skipped_total", data_type="NOTE", status="no_platform_key")


class ParseAndChunkTest(unittest.TestCase):
    def setUp(self):
        self.tables = FakeTables()
        self.tables.put("CustomerNotes", {"customerId": "CU1", "noteKey": "nk-1", "noteValue": "a b c"})
        for patcher in (
            mock.patch.object(content_source, "_get_item", side_effect=self.tables.get_item),
            mock.patch.object(parse_and_chunk_lambda, "create_chunks", side_effect=lambda text, *a, **k: text.split()),
            mock.patch.object(parse_and_chunk_lambda, "get_chunking_params", return_value=(1, 0)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def pointer(self):
        return {
            "data_type": "NOTE", "customer_id": "CU1", "client": "react-app",
            "raw_data": {"note_key": "nk-1"}, "model_type": "voyage", "model_name": "voyage-3.5",
        }

    def test_a_customer_at_a_cap_gets_no_batches(self):
        with mock.patch.object(parse_and_chunk_lambda, "require_within_caps",
                               side_effect=LimitReached("daily_requests", RESET)), \
                mock.patch.object(parse_and_chunk_lambda, "effective_embedding_model") as effective:
            result = parse_and_chunk_lambda.handler(self.pointer(), None)
        self.assertEqual(result, {"batches": [], "code": "LIMIT_REACHED"})
        effective.assert_not_called()

    def test_the_encode_runs_on_the_lock_from_the_first_step(self):
        with mock.patch.object(parse_and_chunk_lambda, "require_within_caps"), \
                mock.patch.object(parse_and_chunk_lambda, "effective_embedding_model",
                                  return_value=("voyage", "voyage-3.5-lite")):
            batches = parse_and_chunk_lambda.handler(self.pointer(), None)["batches"]
        self.assertTrue(batches)
        self.assertEqual({b["model_name"] for b in batches}, {"voyage-3.5-lite"})


def pending_note(customer_id, note_key, model="voyage-3.5"):
    return {
        "customerId": {"S": customer_id}, "noteKey": {"S": note_key}, "noteValue": {"S": "some words"},
        "embedding_status": {"S": "pending"},
        "embedding_model_type": {"S": "voyage"}, "embedding_model": {"S": model},
    }


class AccumulatorTest(unittest.TestCase):
    def setUp(self):
        self.ddb = mock.MagicMock()
        self.s3 = mock.MagicMock()
        self.submitted = []
        self.keys = {}
        for patcher in (
            mock.patch.object(accumulate_voyage_notes_lambda, "dynamodb", self.ddb),
            mock.patch.object(accumulate_voyage_notes_lambda, "s3", self.s3),
            mock.patch.object(accumulate_voyage_notes_lambda, "DOCUMENTS_BUCKET", "docs"),
            mock.patch.object(accumulate_voyage_notes_lambda, "get_chunking_params", return_value=(100, 0)),
            mock.patch.object(accumulate_voyage_notes_lambda, "create_chunks", return_value=["some words"]),
            mock.patch.object(accumulate_voyage_notes_lambda, "effective_embedding_model",
                              side_effect=lambda customer_id, model_type, model_name: (model_type, model_name)),
            mock.patch.object(accumulate_voyage_notes_lambda, "resolve_embedding_key", side_effect=self.resolve),
            mock.patch.object(accumulate_voyage_notes_lambda, "build_embeddings_jsonl", return_value="{}"),
            mock.patch.object(accumulate_voyage_notes_lambda, "upload_batch_file",
                              side_effect=lambda jsonl, api_key: f"file-for-{api_key}"),
            mock.patch.object(accumulate_voyage_notes_lambda, "create_batch", side_effect=self.create_batch),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def resolve(self, customer_id, model_type, model_name):
        key = self.keys[customer_id]
        if isinstance(key, Exception):
            raise key
        return key

    def create_batch(self, file_id, model_name, api_key):
        self.submitted.append(api_key)
        return {"id": f"batch-{len(self.submitted)}"}

    def run_with(self, notes):
        self.ddb.query.return_value = {"Items": notes}
        return accumulate_voyage_notes_lambda.handler({}, None)

    def jobs(self):
        return [c.kwargs["Item"] for c in self.ddb.put_item.call_args_list]

    def claimed(self):
        return {c.kwargs["Key"]["noteKey"]["S"] for c in self.ddb.update_item.call_args_list
                if c.kwargs.get("ConditionExpression") == "#es = :pending"}

    def test_one_platform_key_serves_many_customers_in_one_job_and_byok_keeps_its_own(self):
        self.keys = {
            "P1": EmbeddingKey("pool-plain", "key-free", "voyage-3.5"),
            "P2": EmbeddingKey("pool-plain", "key-free", "voyage-3.5"),
            "B1": EmbeddingKey("own-plain", None, "voyage-3.5"),
        }

        result = self.run_with([pending_note("P1", "n1"), pending_note("P2", "n2"), pending_note("B1", "n3")])

        self.assertEqual(result["submitted_jobs"], 2)
        self.assertEqual(sorted(self.submitted), ["own-plain", "pool-plain"])
        by_owner = {(job.get("platform_key_id") or job.get("customer_id"))["S"]: job for job in self.jobs()}
        self.assertEqual(set(by_owner), {"key-free", "B1"})
        self.assertNotIn("customer_id", by_owner["key-free"])
        refs = json.loads(by_owner["key-free"]["note_refs_json"]["S"])
        self.assertEqual({r["customer_id"] for r in refs}, {"P1", "P2"})
        self.assertNotIn("pool-plain", json.dumps(self.jobs()))

    def test_a_capped_or_keyless_paygo_customer_stays_pending(self):
        self.keys = {
            "CAPPED": EmbeddingLimitReached("voyage", "daily_usd", RESET),
            "NOKEY": EmbeddingNoPlatformKey("voyage"),
            "OK": EmbeddingKey("pool-plain", "key-free", "voyage-3.5"),
        }

        result = self.run_with([pending_note("CAPPED", "n1"), pending_note("NOKEY", "n2"), pending_note("OK", "n3")])

        self.assertEqual(result["notes_submitted"], 1)
        self.assertEqual(self.claimed(), {"n3"})


class PollerTest(unittest.TestCase):
    def output(self):
        lines = [
            {"custom_id": "b0c0", "response": {"status_code": 200, "body": {
                "data": [{"embedding": [0.1]}], "usage": {"total_tokens": 100}}}},
            {"custom_id": "b1c0", "response": {"status_code": 200, "body": {
                "data": [{"embedding": [0.2]}], "usage": {"total_tokens": 300}}}},
            {"custom_id": "b2c0", "response": {"status_code": 200, "body": {
                "data": [{"embedding": [0.3]}], "usage": {"total_tokens": 50}}}},
        ]
        return "\n".join(json.dumps(line) for line in lines)

    def test_a_platform_job_polls_on_its_key_and_splits_the_usage_by_customer(self):
        job = {
            "batch_id": {"S": "batch-1"}, "status": {"S": "in_progress"},
            "platform_key_id": {"S": "key-free"}, "model_name": {"S": "voyage-3.5"},
            "note_refs_json": {"S": "[]"},
        }
        ddb = mock.MagicMock()
        ddb.query.return_value = {"Items": [job]}
        pool = mock.MagicMock()
        pool.secret_of.return_value = "pool-plain"
        batches = [{"customer_id": "P1"}, {"customer_id": "P2"}, {"customer_id": "P1"}]
        with mock.patch.object(poll_voyage_batches_lambda, "dynamodb", ddb), \
                mock.patch.object(poll_voyage_batches_lambda, "s3", mock.MagicMock()), \
                mock.patch.object(poll_voyage_batches_lambda, "default_pool", return_value=pool), \
                mock.patch.object(poll_voyage_batches_lambda, "get_customer_embedding_key") as own_key, \
                mock.patch.object(poll_voyage_batches_lambda, "get_batch",
                                  return_value={"status": "completed", "output_file_id": "out-1"}) as get_batch, \
                mock.patch.object(poll_voyage_batches_lambda, "download_file_content", return_value=self.output()), \
                mock.patch.object(poll_voyage_batches_lambda, "_load_batches", return_value=batches), \
                mock.patch.object(poll_voyage_batches_lambda, "store_batch_results", return_value=(3, 0)), \
                mock.patch.object(poll_voyage_batches_lambda, "get_embedding_cost_per_mtok", return_value=2.0), \
                mock.patch.object(poll_voyage_batches_lambda, "record_embedding_usage") as record:
            result = poll_voyage_batches_lambda.handler({}, None)

        self.assertEqual(result["completed"], 1)
        pool.secret_of.assert_called_once_with("key-free", "EMBEDDING")
        own_key.assert_not_called()
        get_batch.assert_called_once_with("batch-1", "pool-plain")
        calls = {c.args[0]: c for c in record.call_args_list}
        self.assertEqual(set(calls), {"P1", "P2"})
        self.assertEqual(calls["P1"].args[3], 150)
        self.assertAlmostEqual(calls["P1"].args[4], 150 / 1_000_000 * 2.0 * 0.67)
        self.assertEqual(calls["P1"].kwargs, {"request_count": 2, "platform_key_id": "key-free"})
        self.assertEqual(calls["P2"].args[3], 300)

    def test_a_customer_job_keeps_polling_on_the_customers_key(self):
        job = {
            "batch_id": {"S": "batch-2"}, "status": {"S": "in_progress"},
            "customer_id": {"S": "B1"}, "model_name": {"S": "voyage-3.5"},
        }
        ddb = mock.MagicMock()
        ddb.query.return_value = {"Items": [job]}
        with mock.patch.object(poll_voyage_batches_lambda, "dynamodb", ddb), \
                mock.patch.object(poll_voyage_batches_lambda, "s3", mock.MagicMock()), \
                mock.patch.object(poll_voyage_batches_lambda, "get_customer_embedding_key",
                                  return_value="own-plain") as own_key, \
                mock.patch.object(poll_voyage_batches_lambda, "get_batch",
                                  return_value={"status": "in_progress"}) as get_batch:
            result = poll_voyage_batches_lambda.handler({}, None)

        self.assertEqual(result["still_running"], 1)
        own_key.assert_called_once_with("B1", "voyage")
        get_batch.assert_called_once_with("batch-2", "own-plain")


if __name__ == "__main__":
    unittest.main()
