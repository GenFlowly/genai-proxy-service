"""An LLM call's price comes from the AIModelCatalog row the proxy would
use: the model id's own row, else the newest dated snapshot of an alias.
The cases are shared with the proxy's ModelCatalogLookupCasesTest
(fixtures/model_catalog_lookup_cases.json), so the two can't drift. A call
that still can't be priced is counted every time and logged once per model."""
import json
import os
import unittest
from decimal import Decimal
from unittest import mock

from encoding_library.utils import embedding_pricing

_CASES_FILE = os.path.join(os.path.dirname(__file__), "fixtures", "model_catalog_lookup_cases.json")


def load_cases():
    with open(_CASES_FILE) as f:
        return json.load(f)


class _Catalog:
    """DynamoDB over a catalog of model ids per vendor: GetItem on the table
    key, Query on the vendor with begins_with on the model, in sort-key
    order. Every row has input $1 and output $2 per 1M tokens."""

    def __init__(self, catalog):
        self.catalog = catalog

    @staticmethod
    def row(vendor, model):
        return {"aiVendor": vendor, "model": model,
                "inputCostPerMTok": Decimal("1"), "outputCostPerMTok": Decimal("2")}

    def get_item(self, Key, **kwargs):
        vendor, model = Key["aiVendor"], Key["model"]
        return {"Item": self.row(vendor, model)} if model in self.catalog.get(vendor, []) else {}

    def query(self, ExpressionAttributeValues, ScanIndexForward=True, **kwargs):
        vendor, prefix = ExpressionAttributeValues[":v"], ExpressionAttributeValues[":p"]
        rows = sorted(m for m in self.catalog.get(vendor, []) if m.startswith(prefix))
        if not ScanIndexForward:
            rows.reverse()
        return {"Items": [self.row(vendor, m) for m in rows]}


class Base(unittest.TestCase):
    def setUp(self):
        self.cases = load_cases()
        self.table = _Catalog(self.cases["catalog"])
        mock.patch.object(embedding_pricing, "ai_model_catalog_table", self.table).start()
        self.count = mock.patch.object(embedding_pricing, "count").start()
        embedding_pricing._llm_rates.clear()
        embedding_pricing._unpriced_logged.clear()
        self.addCleanup(embedding_pricing._llm_rates.clear)
        self.addCleanup(embedding_pricing._unpriced_logged.clear)
        self.addCleanup(mock.patch.stopall)


class LookupTests(Base):
    def test_every_shared_case_lands_on_its_row(self):
        self.assertTrue(self.cases["cases"])
        for case in self.cases["cases"]:
            item = embedding_pricing._catalog_item(case["vendor"], case["model"])
            self.assertEqual((item or {}).get("model"), case["catalogModel"], f"{case['vendor']}/{case['model']}")

    def test_an_alias_is_priced_at_its_newest_dated_row(self):
        # 1M in at $1 and 0.5M out at $2.
        self.assertEqual(embedding_pricing.get_llm_cost_usd("CLAUDE", "claude-opus-4-5", 1_000_000, 500_000), 2.0)
        self.count.assert_not_called()

    def test_the_exact_row_is_read_with_one_get_item(self):
        with mock.patch.object(self.table, "query") as query:
            self.assertEqual(embedding_pricing.get_llm_cost_usd("OPENAI", "gpt-4o", 1_000_000, 0), 1.0)
        query.assert_not_called()


class UnpricedTests(Base):
    def test_an_unpriced_call_is_counted_each_time_and_logged_once_per_model(self):
        with self.assertLogs(embedding_pricing.logger, level="WARNING") as logs:
            for _ in range(3):
                self.assertIsNone(embedding_pricing.get_llm_cost_usd("OPENAI", "gpt-4o-mini", 10, 5))
            self.assertIsNone(embedding_pricing.get_llm_cost_usd("xai", "grok-9", 10, 5))

        self.assertEqual(self.count.call_args_list, [
            mock.call("llm_cost_unpriced_total", vendor="OPENAI", model="gpt-4o-mini"),
            mock.call("llm_cost_unpriced_total", vendor="OPENAI", model="gpt-4o-mini"),
            mock.call("llm_cost_unpriced_total", vendor="OPENAI", model="gpt-4o-mini"),
            mock.call("llm_cost_unpriced_total", vendor="xai", model="grok-9"),
        ])
        self.assertEqual(len(logs.records), 2)
        self.assertIn("OPENAI/gpt-4o-mini", logs.output[0])

    def test_a_call_with_no_tokens_is_not_a_pricing_gap(self):
        self.assertIsNone(embedding_pricing.get_llm_cost_usd("OPENAI", "gpt-4o-mini", 0, 0))
        self.count.assert_not_called()

    def test_a_catalog_outage_is_not_cached(self):
        with mock.patch.object(self.table, "get_item", side_effect=RuntimeError("throttled")):
            self.assertIsNone(embedding_pricing.get_llm_cost_usd("OPENAI", "gpt-4o", 10, 5))
        self.assertIsNotNone(embedding_pricing.get_llm_cost_usd("OPENAI", "gpt-4o", 10, 5))


if __name__ == "__main__":
    unittest.main()
