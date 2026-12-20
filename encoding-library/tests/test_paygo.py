"""Who a customer is (class, tier) and the FREE caps: the arithmetic, the
UTC resets, what is read and cached, and that only PAYGO FREE is checked."""
import unittest
from datetime import datetime, timezone
from unittest import mock

from encoding_library.utils import paygo
from encoding_library.utils.paygo import CapCounters, CustomerAccount, FreeCaps

NOW = datetime(2026, 12, 16, 18, 30, tzinfo=timezone.utc)


class FakeDynamo:
    def __init__(self, profile=None, counters=None, limits=None):
        self.profile = profile
        self.counters = counters or {}
        self.limits = limits
        self.calls = []

    def query(self, **kwargs):
        self.calls.append(("query", kwargs))
        return {"Items": [self.profile] if self.profile else []}

    def batch_get_item(self, RequestItems):
        self.calls.append(("batch_get_item", RequestItems))
        table, request = next(iter(RequestItems.items()))
        items = []
        for key in request["Keys"]:
            found = self.counters.get(key["usageDate"]["S"])
            if found:
                items.append({"customerId": key["customerId"], "usageDate": key["usageDate"], **found})
        return {"Responses": {table: items}}

    def get_item(self, **kwargs):
        self.calls.append(("get_item", kwargs))
        return {"Item": self.limits} if self.limits else {}


def n(value):
    return {"N": str(value)}


class Base(unittest.TestCase):
    def setUp(self):
        switch = mock.patch.object(paygo, "PAYGO_ENABLED", True)
        switch.start()
        self.addCleanup(switch.stop)

    def install(self, dynamo):
        paygo.clear_caches()
        patch = mock.patch.object(paygo, "_client", lambda: dynamo)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(paygo.clear_caches)
        return dynamo

    def calls(self, dynamo, name):
        return [c for c in dynamo.calls if c[0] == name]


class AccountTests(Base):
    def test_class_tier_and_client_from_one_customer_id_index_query(self):
        dynamo = self.install(FakeDynamo(profile={
            "customerId": {"S": "CU1"}, "accountClass": {"S": "PAYGO"}, "tier": {"S": "PAID"},
            "client": {"S": "REACT_APP"},
        }))

        account = paygo.account_of("CU1")
        paygo.account_of("CU1")

        self.assertEqual(account, CustomerAccount("PAYGO", "PAID", "REACT_APP"))
        (_, query), = self.calls(dynamo, "query")
        self.assertEqual(query["IndexName"], "customerIdIndex")
        self.assertEqual(query["Limit"], 1)
        self.assertIn("ProjectionExpression", query)

    def test_no_row_or_no_class_is_unclassified(self):
        self.install(FakeDynamo())
        self.assertEqual(paygo.account_of("CU1"), paygo.UNCLASSIFIED)
        self.assertIsNone(paygo.UNCLASSIFIED.platform_tier)
        self.assertFalse(paygo.UNCLASSIFIED.is_capped)

    def test_platform_tiers(self):
        self.assertEqual(CustomerAccount("PAYGO", "FREE").platform_tier, "FREE")
        self.assertEqual(CustomerAccount("PAYGO", None).platform_tier, "FREE")
        self.assertEqual(CustomerAccount("PAYGO", "PAID").platform_tier, "PAID")
        self.assertIsNone(CustomerAccount("BYOK", "FREE").platform_tier)
        self.assertEqual(CustomerAccount("PAYGO", "PAID", "ADMIN_PANEL").platform_tier, "ANY")

    def test_capped(self):
        self.assertTrue(CustomerAccount("PAYGO", "FREE").is_capped)
        self.assertTrue(CustomerAccount("PAYGO", None).is_capped)
        self.assertFalse(CustomerAccount("PAYGO", "PAID").is_capped)
        self.assertFalse(CustomerAccount("BYOK", "FREE").is_capped)


class ArithmeticTests(unittest.TestCase):
    caps = FreeCaps(1.0, 10.0, 200)

    def test_under_every_cap_runs(self):
        self.assertIsNone(paygo.reached_cap(CapCounters(0.99, 9.99, 199), self.caps, NOW))

    def test_at_a_cap_is_reached(self):
        reached = paygo.reached_cap(CapCounters(1.0, 1.0, 0), self.caps, NOW)
        self.assertEqual((reached.cap, reached.resets_at), ("daily_usd", datetime(2026, 12, 17, tzinfo=timezone.utc)))
        self.assertEqual(paygo.reached_cap(CapCounters(0, 0, 200), self.caps, NOW).cap, "daily_requests")

    def test_the_month_wins_since_it_resets_last(self):
        reached = paygo.reached_cap(CapCounters(5.0, 10.0, 500), self.caps, NOW)
        self.assertEqual((reached.cap, reached.resets_at), ("monthly_usd", datetime(2027, 1, 1, tzinfo=timezone.utc)))

    def test_a_zero_cap_stops_everything(self):
        self.assertIsNotNone(paygo.reached_cap(CapCounters(), FreeCaps(0, 10, 200), NOW))

    def test_utc_resets(self):
        late = datetime(2026, 12, 31, 23, 59, tzinfo=timezone.utc)
        self.assertEqual(paygo.day_resets_at(late), datetime(2027, 1, 1, tzinfo=timezone.utc))
        self.assertEqual(paygo.month_resets_at(late), datetime(2027, 1, 1, tzinfo=timezone.utc))
        self.assertEqual(paygo.utc_day(datetime.fromisoformat("2026-12-16T23:30:00-05:00")), "2026-12-17")

    def test_the_refusal_carries_the_proxy_code_and_params(self):
        refusal = paygo.LimitReached("daily_usd", datetime(2026, 12, 17, tzinfo=timezone.utc))
        self.assertEqual(refusal.code, "LIMIT_REACHED")
        self.assertEqual(refusal.params, {"cap": "daily_usd", "resetsAt": "2026-12-17T00:00:00Z"})
        self.assertEqual(paygo.NoPlatformKey("voyage").code, "NO_PLATFORM_KEY")


class CheckTests(Base):
    free = CustomerAccount("PAYGO", "FREE")

    def test_only_paygo_free_reads_anything(self):
        dynamo = self.install(FakeDynamo())
        for account in (CustomerAccount("PAYGO", "PAID"), CustomerAccount("BYOK"), paygo.UNCLASSIFIED):
            self.assertIsNone(paygo.check_caps("CU1", account, NOW))
        self.assertEqual(dynamo.calls, [])

    def test_counters_with_one_batch_get_of_the_day_and_month_items(self):
        dynamo = self.install(FakeDynamo(counters={"cap#2026-12-16": {"costUsd": n(0.4), "requestCount": n(200)}}))

        reached = paygo.check_caps("CU1", self.free, NOW)

        self.assertEqual(reached.cap, "daily_requests")
        (_, request), = self.calls(dynamo, "batch_get_item")
        keys = [k["usageDate"]["S"] for k in request["CustomerAIUsage"]["Keys"]]
        self.assertEqual(keys, ["cap#2026-12-16", "cap#2026-12"])
        self.assertIn("ProjectionExpression", request["CustomerAIUsage"])

    def test_counters_are_cached_ten_seconds_and_caps_thirty(self):
        dynamo = self.install(FakeDynamo())
        clock = [100.0]
        with mock.patch.object(paygo._counters, "_clock", lambda: clock[0]), \
                mock.patch.object(paygo._limits, "_clock", lambda: clock[0]):
            paygo.check_caps("CU1", self.free, NOW)
            paygo.check_caps("CU1", self.free, NOW)
            clock[0] += 11
            paygo.check_caps("CU1", self.free, NOW)
            clock[0] += 20
            paygo.check_caps("CU1", self.free, NOW)

        self.assertEqual(len(self.calls(dynamo, "batch_get_item")), 3)
        self.assertEqual(len(self.calls(dynamo, "get_item")), 2)

    def test_saved_caps_override_the_defaults_field_by_field(self):
        dynamo = self.install(FakeDynamo(
            counters={"cap#2026-12": {"costUsd": n(3.0)}},
            limits={"free": {"M": {"usdPerMonth": n(2.5)}}},
        ))

        reached = paygo.check_caps("CU1", self.free, NOW)

        self.assertEqual(reached.cap, "monthly_usd")
        (_, get), = self.calls(dynamo, "get_item")
        self.assertEqual(get["Key"], {"customerId": {"S": "#paygo-limits"}})
        self.assertEqual(paygo.free_caps(), FreeCaps(1.0, 2.5, 200))

    def test_a_failed_read_lets_the_request_through(self):
        dynamo = self.install(FakeDynamo())
        dynamo.batch_get_item = mock.Mock(side_effect=RuntimeError("throttled"))
        self.assertIsNone(paygo.check_caps("CU1", self.free, NOW))

    def test_require_raises_the_refusal(self):
        self.install(FakeDynamo(counters={"cap#2026-12-16": {"costUsd": n(1.5)}}))
        with mock.patch.object(paygo, "_utcnow", lambda: NOW), self.assertRaises(paygo.LimitReached) as raised:
            paygo.require_within_caps("CU1", self.free)
        self.assertEqual(raised.exception.cap, "daily_usd")


class SwitchOffTests(unittest.TestCase):
    """PAYGO_ENABLED off: a profile that says PAYGO FREE is unclassified,
    never capped, and nothing is read."""

    def setUp(self):
        paygo.clear_caches()
        self.dynamo = mock.Mock(side_effect=AssertionError("no DynamoDB call while PAYGO is off"))
        for patcher in (
            mock.patch.object(paygo, "PAYGO_ENABLED", False),
            mock.patch.object(paygo, "_client", self.dynamo),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(paygo.clear_caches)

    def test_off_unless_the_env_says_true(self):
        self.assertFalse(paygo.enabled())
        self.assertFalse(paygo._env_enabled({}))
        for value, expected in (("true", True), (" TRUE ", True), ("false", False), ("", False), ("1", False)):
            self.assertEqual(paygo._env_enabled({"PAYGO_ENABLED": value}), expected, value)

    def test_every_customer_is_unclassified_with_no_read(self):
        self.assertEqual(paygo.account_of("CU1"), paygo.UNCLASSIFIED)
        self.assertIsNone(paygo.account_of("CU1").platform_tier)
        self.dynamo.assert_not_called()

    def test_no_one_is_capped_with_no_read(self):
        free = CustomerAccount("PAYGO", "FREE")
        self.assertIsNone(paygo.check_caps("CU1", free, NOW))
        self.assertIsNone(paygo.check_caps("CU1"))
        paygo.require_within_caps("CU1", free)
        paygo.require_within_caps("CU1")
        self.dynamo.assert_not_called()


if __name__ == "__main__":
    unittest.main()
