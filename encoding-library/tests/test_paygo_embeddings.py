"""Where the usage of an embedding, and of a call on a platform key, lands: the customer's rollup, the counters
of the FREE caps, and the key's own usage."""
import unittest
from decimal import Decimal
from unittest import mock

from encoding_library.utils import paygo, usage_tracking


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


if __name__ == "__main__":
    unittest.main()
