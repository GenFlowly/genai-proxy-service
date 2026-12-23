"""Embedding keys for both customer classes: BYOK on their own key only,
PAYGO on their own key first, then an EMBEDDING platform key of their tier
for exactly the model asked for (a lock is adopted up front, never swapped
in under a collection), refused at a FREE cap or when no key serves them.
And where the usage of a platform-key call lands."""
import json
import unittest
from datetime import datetime, timezone
from decimal import Decimal
from unittest import mock

from encoding_library.utils import embedding_utils, paygo, platform_keys, usage_tracking, vendor_keys, voyage_batch
from encoding_library.utils.embedding_utils import (
    EmbeddingKeyMissing, EmbeddingKeyRejected, EmbeddingLimitReached, EmbeddingNoPlatformKey,
)
from encoding_library.utils.paygo import CapReached, CustomerAccount
from encoding_library.utils.platform_keys import KIND_EMBEDDING, PlatformKeyPool

FREE = CustomerAccount("PAYGO", "FREE")
PAID = CustomerAccount("PAYGO", "PAID")
BYOK = CustomerAccount("BYOK")


def key_row(key_id, tier="FREE", locked=None, vendor="voyage"):
    item = {
        "keyId": {"S": key_id}, "kind": {"S": KIND_EMBEDDING}, "aiVendor": {"S": vendor}, "tier": {"S": tier},
        "status": {"S": "ACTIVE"}, "encryptedKey": {"S": f"cipher-{key_id}"},
    }
    if locked:
        item["lockedModel"] = {"S": locked}
    return item


class FakeKeysDynamo:
    def __init__(self, rows):
        self.rows = rows

    def query(self, **kwargs):
        return {"Items": self.rows}

    def update_item(self, **kwargs):
        return {}


class Base(unittest.TestCase):
    def setUp(self):
        self.own_keys = {}
        self.account = BYOK
        self.reached = None
        self.rows = []
        patches = [
            mock.patch.object(paygo, "PAYGO_ENABLED", True),
            mock.patch.object(vendor_keys, "_get_decrypted_key",
                              lambda customer_id, vendor: self.own_keys.get((customer_id, vendor))),
            mock.patch.object(vendor_keys, "_has_own_key",
                              lambda customer_id, vendor: (customer_id, vendor) in self.own_keys),
            mock.patch.object(paygo, "account_of", lambda customer_id: self.account),
            mock.patch.object(paygo, "check_caps", lambda customer_id, account=None: self.reached),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.pool = PlatformKeyPool(
            dynamodb_client=FakeKeysDynamo(self.rows), decrypt=lambda c: f"plain-{c}", background=False,
        )
        platform_keys.set_default_pool(self.pool)
        self.addCleanup(platform_keys.set_default_pool, None)


class SwitchOffTests(unittest.TestCase):
    """PAYGO_ENABLED off: embedding keys resolve BYOK only, with no account
    or cap read, whatever the customer's profile says."""

    def setUp(self):
        self.own_keys = {}
        self.rows = [key_row("free", tier="FREE"), key_row("any", tier="ANY"), key_row("lite", tier="ANY", locked="voyage-3.5-lite")]
        self.dynamo = mock.Mock(side_effect=AssertionError("no DynamoDB call while PAYGO is off"))
        paygo.clear_caches()
        self.addCleanup(paygo.clear_caches)
        for patch in (
            mock.patch.object(paygo, "PAYGO_ENABLED", False),
            mock.patch.object(paygo, "_client", self.dynamo),
            mock.patch.object(vendor_keys, "_get_decrypted_key",
                              lambda customer_id, vendor: self.own_keys.get((customer_id, vendor))),
            mock.patch.object(vendor_keys, "_has_own_key",
                              lambda customer_id, vendor: (customer_id, vendor) in self.own_keys),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.pool = PlatformKeyPool(
            dynamodb_client=FakeKeysDynamo(self.rows), decrypt=lambda c: f"plain-{c}", background=False,
        )
        platform_keys.set_default_pool(self.pool)
        self.addCleanup(platform_keys.set_default_pool, None)

    def test_own_key_or_none_never_the_pool(self):
        with mock.patch.object(self.pool, "select") as select:
            self.assertIsNone(vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5"))
            self.own_keys[("CU1", "VOYAGE")] = "own"
            key = vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5")
        self.assertEqual((key.api_key, key.platform_key_id), ("own", None))
        select.assert_not_called()
        self.dynamo.assert_not_called()

    def test_an_encode_keeps_the_model_asked_for(self):
        self.assertEqual(vendor_keys.effective_embedding_model("CU1", "voyage", "voyage-3.5"), ("voyage", "voyage-3.5"))
        self.dynamo.assert_not_called()


class ResolveTests(Base):
    def test_byok_runs_on_its_own_key_and_never_on_the_pool(self):
        self.rows.append(key_row("p1", tier="ANY"))
        self.own_keys[("CU1", "VOYAGE")] = "own"
        self.assertEqual(vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5").api_key, "own")
        self.assertIsNone(vendor_keys.resolve_embedding_key("CU2", "voyage", "voyage-3.5"))

    def test_paygo_own_key_wins(self):
        self.account = FREE
        self.rows.append(key_row("p1"))
        self.own_keys[("CU1", "VOYAGE")] = "own"
        key = vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5")
        self.assertEqual((key.api_key, key.platform_key_id), ("own", None))

    def test_paygo_without_a_key_runs_on_a_key_of_its_tier(self):
        self.rows.extend([key_row("paid", tier="PAID"), key_row("free", tier="FREE")])
        self.account = FREE
        key = vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5")
        self.assertEqual((key.api_key, key.platform_key_id, key.model), ("plain-cipher-free", "free", "voyage-3.5"))
        self.account = PAID
        self.assertEqual(vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5").platform_key_id, "paid")

    def test_no_platform_key_is_refused_as_a_missing_key(self):
        self.rows.append(key_row("paid", tier="PAID"))
        self.account = FREE
        with self.assertRaises(EmbeddingNoPlatformKey) as raised:
            vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5")
        self.assertIsInstance(raised.exception, EmbeddingKeyMissing)
        self.assertEqual(raised.exception.code, "NO_PLATFORM_KEY")

    def test_at_a_cap_nothing_is_picked(self):
        self.rows.append(key_row("free"))
        self.account = FREE
        self.reached = CapReached("daily_usd", datetime(2026, 12, 17, tzinfo=timezone.utc))
        with self.assertRaises(EmbeddingLimitReached) as raised:
            vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5")
        self.assertIsInstance(raised.exception, EmbeddingKeyMissing)
        self.assertEqual(raised.exception.params, {"cap": "daily_usd", "resetsAt": "2026-12-17T00:00:00Z"})

    def test_a_key_locked_to_another_model_never_embeds_under_this_one(self):
        self.rows.append(key_row("lite", locked="voyage-3.5-lite"))
        self.account = FREE
        with self.assertRaises(EmbeddingNoPlatformKey):
            vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5")
        self.assertEqual(vendor_keys.resolve_embedding_key("CU1", "voyage", "voyage-3.5-lite").model,
                         "voyage-3.5-lite")

    def test_an_encode_adopts_the_lock_up_front(self):
        self.rows.append(key_row("lite", locked="voyage-3.5-lite"))
        self.account = FREE
        self.assertEqual(vendor_keys.effective_embedding_model("CU1", "voyage", "voyage-3.5"),
                         ("voyage", "voyage-3.5-lite"))
        self.account = BYOK
        self.assertEqual(vendor_keys.effective_embedding_model("CU1", "voyage", "voyage-3.5"),
                         ("voyage", "voyage-3.5"))
        self.account = FREE
        self.own_keys[("CU1", "VOYAGE")] = "own"
        self.assertEqual(vendor_keys.effective_embedding_model("CU1", "voyage", "voyage-3.5"),
                         ("voyage", "voyage-3.5"))

    def test_local_models_need_nothing(self):
        self.assertIsNone(vendor_keys.resolve_embedding_key("CU1", "sentence-transformer", "all-MiniLM-L6-v2"))


class EncoderTests(Base):
    def setUp(self):
        super().setUp()
        embedding_utils._client_cache.clear()
        embedding_utils._platform_key_of_client.clear()
        self.addCleanup(embedding_utils._client_cache.clear)
        self.addCleanup(embedding_utils._platform_key_of_client.clear)

    def encoder(self, customer_id, model="voyage-context-3"):
        with mock.patch.object(vendor_keys, "get_customer_hf_token", lambda customer_id: None):
            return embedding_utils.get_embedding_model_for_customer(customer_id, "voyage", model)

    def test_the_platform_key_travels_with_the_encoder(self):
        self.rows.append(key_row("free"))
        self.account = FREE
        encoder = self.encoder("CU1")
        self.assertEqual(embedding_utils.platform_key_of(encoder), "free")

        self.own_keys[("CU2", "VOYAGE")] = "own"
        self.assertIsNone(embedding_utils.platform_key_of(self.encoder("CU2")))

    def test_an_evicted_client_is_forgotten(self):
        self.rows.append(key_row("free"))
        self.account = FREE
        encoder = self.encoder("CU1")
        with mock.patch.object(embedding_utils, "_CLIENT_CACHE_MAX", 0):
            embedding_utils._cached_client(("other",), lambda: object())
        self.assertIsNone(embedding_utils.platform_key_of(encoder))

    def test_a_call_on_a_platform_key_records_it(self):
        self.rows.append(key_row("free"))
        self.account = FREE
        encoder = self.encoder("CU1")
        with mock.patch.object(encoder, "_call_with_usage", return_value=([[[0.1]]], 40)), \
                mock.patch.object(usage_tracking, "_IN_LAMBDA", True), \
                mock.patch.object(usage_tracking, "record_embedding_usage") as record, \
                mock.patch("encoding_library.utils.embedding_pricing.get_embedding_cost_per_mtok", return_value=None):
            embedding_utils.create_embeddings(["a"], encoder, customer_id="CU1")
        record.assert_called_once_with(
            "CU1", "VOYAGE", "voyage-context-3", 40, None, request_count=1, platform_key_id="free")


    def test_a_refused_platform_key_is_reported_and_a_rate_limited_one_cools_down(self):
        import requests
        self.rows.append(key_row("free"))
        self.account = FREE
        encoder = self.encoder("CU1")

        def http_error(status):
            response = requests.Response()
            response.status_code = status
            return requests.HTTPError(f"{status} Client Error", response=response)

        with mock.patch.object(self.pool, "report_rejected") as rejected, \
                mock.patch.object(self.pool, "cool_down") as cool_down:
            # A refused key ends as EmbeddingKeyRejected, without the vendor's text (UA-513).
            for status, raised in ((401, EmbeddingKeyRejected), (429, requests.HTTPError), (500, requests.HTTPError)):
                with mock.patch.object(encoder, "_call_with_usage", side_effect=http_error(status)), \
                        self.assertRaises(raised):
                    embedding_utils.create_embeddings(["a"], encoder, customer_id="CU1")

        rejected.assert_called_once_with("free", "Rejected by the vendor during an embedding")
        cool_down.assert_called_once_with("free")


class UsageWriteTests(unittest.TestCase):
    def setUp(self):
        patches = [
            mock.patch.object(paygo, "PAYGO_ENABLED", True),
            mock.patch.object(usage_tracking, "_IN_LAMBDA", True),
            mock.patch.object(usage_tracking, "_today_iso", lambda: "2026-12-16"),
        ]
        self.usage = mock.patch.object(usage_tracking, "customer_api_usage_table").start()
        self.keys = mock.patch.object(usage_tracking, "system_api_key_usage_table").start()
        for patch in patches:
            patch.start()
        self.addCleanup(mock.patch.stopall)

    def by_key(self, table):
        return {c.kwargs["Key"]["usageDate"]: c.kwargs for c in table.update_item.call_args_list}

    def test_every_customer_gets_the_two_cap_counters(self):
        usage_tracking.record_embedding_usage("CU1", "VOYAGE", "voyage-3.5", 120, 0.25, request_count=3)

        writes = self.by_key(self.usage)
        self.assertEqual(set(writes), {"2026-12-16#embedding#VOYAGE#voyage-3.5", "cap#2026-12-16", "cap#2026-12"})
        for sort_key in ("cap#2026-12-16", "cap#2026-12"):
            write = writes[sort_key]
            self.assertEqual(write["UpdateExpression"], "ADD #count :n, #cost :cost")
            self.assertEqual(write["ExpressionAttributeNames"], {"#count": "requestCount", "#cost": "costUsd"})
            self.assertEqual(write["ExpressionAttributeValues"], {":n": 3, ":cost": Decimal("0.25")})
        self.keys.update_item.assert_not_called()

    def test_with_paygo_off_no_cap_counter_is_written(self):
        with mock.patch.object(paygo, "PAYGO_ENABLED", False):
            usage_tracking.record_embedding_usage("CU1", "VOYAGE", "voyage-3.5", 120, 0.25, request_count=3)

        self.assertEqual(set(self.by_key(self.usage)), {"2026-12-16#embedding#VOYAGE#voyage-3.5"})

    def test_an_unpriced_call_adds_requests_only(self):
        usage_tracking.record_embedding_usage("CU1", "VOYAGE", "voyage-3.5", 5, None)
        self.assertEqual(self.by_key(self.usage)["cap#2026-12"]["ExpressionAttributeValues"], {":n": 1})

    def test_a_platform_key_call_lands_on_the_key_too(self):
        usage_tracking.record_embedding_usage(
            "CU1", "VOYAGE", "voyage-3.5", 120, 0.25, request_count=2, platform_key_id="key-1")

        write = self.keys.update_item.call_args.kwargs
        self.assertEqual(write["Key"], {"keyId": "key-1", "usageDate": "2026-12-16"})
        names = write["ExpressionAttributeNames"]
        values = write["ExpressionAttributeValues"]
        added = {names[f"#t{i}"]: values[f":v{i}"] for i in range(3)}
        self.assertEqual(added, {"requestCount": 2, "inputTokens": 120, "costUsd": Decimal("0.25")})
        self.assertEqual({names[f"#m{i}"] for i in range(3)}, {
            "model#voyage-3.5#requestCount", "model#voyage-3.5#inputTokens", "model#voyage-3.5#costUsd"})
        self.assertTrue(write["UpdateExpression"].startswith("ADD "))

    def test_a_failed_write_never_breaks_the_call(self):
        self.usage.update_item.side_effect = RuntimeError("throttled")
        self.keys.update_item.side_effect = RuntimeError("throttled")
        usage_tracking.record_embedding_usage("CU1", "VOYAGE", "voyage-3.5", 5, 0.1, platform_key_id="key-1")

    def test_a_server_writes_the_extra_items_off_the_callers_thread(self):
        writes = usage_tracking._BackgroundWrites()
        with mock.patch.object(usage_tracking, "_IN_LAMBDA", False), \
                mock.patch.object(usage_tracking, "_background_writes", writes):
            usage_tracking.record_embedding_usage("CU1", "VOYAGE", "voyage-3.5", 5, 0.1, platform_key_id="key-1")
            writes._queue.join()
        self.assertEqual(len(self.usage.update_item.call_args_list), 3)
        self.assertEqual(len(self.keys.update_item.call_args_list), 1)


class LlmKeyUsageTests(unittest.TestCase):
    def setUp(self):
        from encoding_library.utils import embedding_pricing
        self.pricing = embedding_pricing
        embedding_pricing._llm_rates.clear()
        self.addCleanup(embedding_pricing._llm_rates.clear)
        self.catalog = mock.patch.object(embedding_pricing, "ai_model_catalog_table").start()
        self.keys = mock.patch.object(usage_tracking, "system_api_key_usage_table").start()
        self.usage = mock.patch.object(usage_tracking, "customer_api_usage_table").start()
        mock.patch.object(usage_tracking, "_IN_LAMBDA", True).start()
        mock.patch.object(usage_tracking, "_today_iso", lambda: "2026-12-16").start()
        self.addCleanup(mock.patch.stopall)

    def test_the_proxys_arithmetic(self):
        self.catalog.get_item.return_value = {"Item": {
            "inputCostPerMTok": Decimal("2"), "outputCostPerMTok": Decimal("8"), "cacheReadCostPerMTok": Decimal("0.5"),
        }}
        cost = self.pricing.get_llm_cost_usd("CLAUDE", "claude-x", 1_000_000, 500_000, 200_000, 100_000)
        # 700k fresh at 2, 200k reads at 0.5, 100k writes at the input rate, 500k out at 8.
        self.assertAlmostEqual(cost, 1.4 + 0.1 + 0.2 + 4.0)
        self.assertEqual(self.catalog.get_item.call_args.kwargs["Key"], {"aiVendor": "CLAUDE", "model": "claude-x"})
        self.pricing.get_llm_cost_usd("CLAUDE", "claude-x", 1, 1)
        self.assertEqual(self.catalog.get_item.call_count, 1)

    def test_an_unpriced_model_has_no_cost(self):
        self.catalog.get_item.return_value = {}
        self.assertIsNone(self.pricing.get_llm_cost_usd("xai", "grok", 10, 10))

    def test_a_call_on_a_picked_key_lands_on_the_key_only(self):
        self.catalog.get_item.return_value = {"Item": {"inputCostPerMTok": Decimal("1"), "outputCostPerMTok": Decimal("2")}}

        usage_tracking.record_platform_key_llm_usage("key-1", "OPENAI", "gpt-5", 1000, 500, 100, 0)

        write = self.keys.update_item.call_args.kwargs
        self.assertEqual(write["Key"], {"keyId": "key-1", "usageDate": "2026-12-16"})
        names, values = write["ExpressionAttributeNames"], write["ExpressionAttributeValues"]
        added = {names[k]: values[":v" + k[2:]] for k in names if k.startswith("#t")}
        self.assertEqual(added["requestCount"], 1)
        self.assertEqual((added["inputTokens"], added["outputTokens"], added["cacheReadTokens"]), (1000, 500, 100))
        self.assertEqual(added["costUsd"], Decimal(str(round((900 * 1 + 100 * 1 + 500 * 2) / 1_000_000, 10))))
        self.assertIn("model#gpt-5#outputTokens", names.values())
        self.usage.update_item.assert_not_called()


class BatchSplitTests(unittest.TestCase):
    def test_a_shared_job_is_split_by_item(self):
        lines = [
            {"custom_id": "b0c0", "response": {"status_code": 200, "body": {
                "data": [{"embedding": [0.1]}], "usage": {"total_tokens": 5}}}},
            {"custom_id": "b0c1", "response": {"status_code": 200, "body": {
                "data": [{"embedding": [0.2]}], "usage": {"total_tokens": 6}}}},
            {"custom_id": "b1c0", "response": {"status_code": 200, "body": {"data": [{"embedding": [0.3]}]}}},
            {"custom_id": "b2", "response": {"status_code": 200, "body": {
                "data": [{"data": [{"index": 0, "embedding": [0.4]}]}], "usage": {"total_tokens": 9}}}},
            {"custom_id": "b3c0", "response": {"status_code": 500, "body": {}}},
        ]
        content = "\n".join(json.dumps(line) for line in lines)

        vectors, per_item = voyage_batch.parse_batch_results_itemized(content)

        self.assertEqual(per_item, {0: (11, 2), 1: (None, 1), 2: (9, 1)})
        self.assertEqual(sorted(vectors), ["b0c0", "b0c1", "b1c0", "b2c0"])
        self.assertEqual(voyage_batch.parse_batch_results_counted(content)[1:], (20, 4))


if __name__ == "__main__":
    unittest.main()
