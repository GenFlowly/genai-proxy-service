"""The platform key pool: what it loads, which key a pick gets, and how a
vendor's 401 and 429 change that. Same rules as the proxy's PlatformKeyPool."""
import unittest
from datetime import datetime, timedelta, timezone

from botocore.exceptions import ClientError

from encoding_library.utils import platform_keys
from encoding_library.utils.platform_keys import (
    KIND_EMBEDDING,
    KIND_LLM,
    PlatformKeyPool,
    classify_failure,
)

NOW = datetime(2026, 12, 16, 12, 0, tzinfo=timezone.utc)


def row(key_id, vendor="openai", kind=KIND_LLM, tier="ANY", status="ACTIVE", locked=None, retire_at=None,
        cipher=None):
    item = {
        "keyId": {"S": key_id}, "kind": {"S": kind}, "aiVendor": {"S": vendor}, "tier": {"S": tier},
        "status": {"S": status}, "encryptedKey": {"S": cipher or f"cipher-{key_id}"},
    }
    if locked:
        item["lockedModel"] = {"S": locked}
    if retire_at:
        item["retireAt"] = {"S": retire_at}
    return item


class FakeDynamo:
    """kindIndex queries answered from `rows` (paged two at a time), every
    update recorded; `fail_update` makes the status change fail its condition."""

    def __init__(self, rows):
        self.rows = rows
        self.queries = []
        self.updates = []
        self.fail_update = False

    def query(self, **kwargs):
        self.queries.append(kwargs)
        kind = kwargs["ExpressionAttributeValues"][":kind"]["S"]
        matching = [r for r in self.rows if r["kind"]["S"] == kind]
        start = int((kwargs.get("ExclusiveStartKey") or {}).get("i", 0))
        page = matching[start:start + 2]
        out = {"Items": page}
        if start + 2 < len(matching):
            out["LastEvaluatedKey"] = {"i": start + 2}
        return out

    def update_item(self, **kwargs):
        self.updates.append(kwargs)
        if self.fail_update and kwargs["TableName"] == "SystemApiKeys" and "#status" in kwargs.get(
                "ExpressionAttributeNames", {}):
            raise ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "UpdateItem")
        return {}


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def pool_of(rows, clock=None, decrypts=None):
    dynamo = FakeDynamo(rows)
    seen = decrypts if decrypts is not None else []

    def decrypt(cipher):
        seen.append(cipher)
        return f"plain-{cipher}"

    pool = PlatformKeyPool(dynamodb_client=dynamo, decrypt=decrypt, clock=clock or Clock(), now=lambda: NOW,
                           background=False)
    return pool, dynamo


class LoadTests(unittest.TestCase):
    def test_one_query_per_kind_on_the_kind_index_paged_and_projected(self):
        pool, dynamo = pool_of([row("k1"), row("k2"), row("k3"), row("e1", "voyage", KIND_EMBEDDING)])

        self.assertIsNotNone(pool.select(KIND_LLM, "openai", "FREE", "gpt-4o"))

        llm_queries = [q for q in dynamo.queries if q["ExpressionAttributeValues"][":kind"]["S"] == KIND_LLM]
        self.assertEqual(len(llm_queries), 2)
        self.assertEqual(llm_queries[0]["IndexName"], "kindIndex")
        self.assertIn("ProjectionExpression", llm_queries[0])
        self.assertEqual(len(dynamo.queries), 2)
        self.assertEqual(len(pool.entries(KIND_LLM)), 3)

    def test_only_selectable_keys_are_decrypted_and_once_per_ciphertext(self):
        clock = Clock()
        decrypts = []
        pool, dynamo = pool_of([row("a"), row("b", status="STANDBY"), row("c", status="RETIRING")], clock, decrypts)

        pool.entries(KIND_LLM)
        clock.t += 61
        pool.entries(KIND_LLM)

        self.assertEqual(sorted(decrypts), ["cipher-a", "cipher-c"])
        self.assertEqual(len(dynamo.queries), 4)

    def test_a_rotated_ciphertext_is_decrypted_again(self):
        clock = Clock()
        decrypts = []
        rows = [row("a")]
        pool, dynamo = pool_of(rows, clock, decrypts)
        pool.entries(KIND_LLM)
        dynamo.rows[0] = row("a", cipher="cipher-new")
        clock.t += 61

        selection = pool.select(KIND_LLM, "openai", "ANY", "gpt-4o")

        self.assertEqual(decrypts, ["cipher-a", "cipher-new"])
        self.assertEqual(selection.api_key, "plain-cipher-new")

    def test_a_failed_reload_keeps_serving_the_last_load(self):
        clock = Clock()
        pool, dynamo = pool_of([row("a")], clock)
        pool.entries(KIND_LLM)
        clock.t += 61
        dynamo.query = lambda **kwargs: (_ for _ in ()).throw(RuntimeError("throttled"))

        self.assertEqual(pool.select(KIND_LLM, "openai", "ANY", "m").key_id, "a")

    def test_a_key_that_fails_to_decrypt_is_not_used(self):
        dynamo = FakeDynamo([row("a")])

        def decrypt(cipher):
            raise RuntimeError("kms down")

        pool = PlatformKeyPool(dynamodb_client=dynamo, decrypt=decrypt, clock=Clock(), now=lambda: NOW,
                               background=False)
        self.assertIsNone(pool.select(KIND_LLM, "openai", "ANY", "m"))


class SelectTests(unittest.TestCase):
    def test_tiers(self):
        pool, _ = pool_of([row("free", tier="FREE"), row("paid", tier="PAID"), row("any", tier="ANY")])

        def ids(tier):
            seen = set()
            for _ in range(5):
                seen.add(pool.select(KIND_LLM, "openai", tier, "m").key_id)
            return seen

        self.assertEqual(ids("FREE"), {"free", "any"})
        self.assertEqual(ids("PAID"), {"paid", "any"})
        self.assertEqual(ids("ANY"), {"free", "paid", "any"})
        self.assertIsNone(pool.select(KIND_LLM, "openai", None, "m"))

    def test_active_before_retiring_then_least_recently_picked(self):
        later = (NOW + timedelta(days=3)).isoformat()
        pool, _ = pool_of([row("r", status="RETIRING", retire_at=later), row("a1"), row("a2")])

        picks = [pool.select(KIND_LLM, "openai", "FREE", "m").key_id for _ in range(4)]

        self.assertEqual(picks, ["a1", "a2", "a1", "a2"])
        self.assertEqual(pool.select(KIND_LLM, "openai", "FREE", "m", exclude={"a1", "a2"}).key_id, "r")

    def test_a_retiring_key_past_its_retire_time_is_not_used(self):
        pool, _ = pool_of([row("r", status="RETIRING", retire_at=(NOW - timedelta(minutes=1)).isoformat())])
        self.assertIsNone(pool.select(KIND_LLM, "openai", "FREE", "m"))

    def test_vendor_and_kind_must_match(self):
        pool, _ = pool_of([row("a", vendor="anthropic"), row("e", vendor="voyage", kind=KIND_EMBEDDING)])
        self.assertIsNone(pool.select(KIND_LLM, "openai", "ANY", "m"))
        self.assertIsNone(pool.select(KIND_LLM, "voyage", "ANY", "m"))
        self.assertEqual(pool.select(KIND_EMBEDDING, "voyage", "ANY", "voyage-3.5").key_id, "e")

    def test_a_locked_key_runs_its_model_and_an_unlocked_one_needs_a_model(self):
        pool, _ = pool_of([row("locked", locked="gpt-4o-mini")])
        selection = pool.select(KIND_LLM, "openai", "FREE", "gpt-5")
        self.assertEqual((selection.model, selection.locked_model), ("gpt-4o-mini", "gpt-4o-mini"))
        self.assertEqual(pool.select(KIND_LLM, "openai", "FREE", None).model, "gpt-4o-mini")

        unlocked, _ = pool_of([row("open")])
        self.assertIsNone(unlocked.select(KIND_LLM, "openai", "FREE", None))
        self.assertEqual(unlocked.select(KIND_LLM, "openai", "FREE", "gpt-5").model, "gpt-5")

    def test_a_caller_running_its_own_model_takes_an_unlocked_key_without_naming_one(self):
        pool, _ = pool_of([row("open")])
        selection = pool.select(KIND_LLM, "openai", "FREE", None, any_model=True)
        self.assertEqual((selection.key_id, selection.model, selection.locked_model), ("open", None, None))

    def test_exact_model_skips_keys_locked_to_another_model(self):
        pool, _ = pool_of([row("lite", "voyage", KIND_EMBEDDING, locked="voyage-3.5-lite")])
        self.assertIsNone(pool.select(KIND_EMBEDDING, "voyage", "FREE", "voyage-3.5", exact_model=True))
        self.assertEqual(
            pool.select(KIND_EMBEDDING, "voyage", "FREE", "voyage-3.5-lite", exact_model=True).key_id, "lite")
        self.assertEqual(pool.locked_model_for(KIND_EMBEDDING, "voyage", "FREE", "voyage-3.5"), "voyage-3.5-lite")

    def test_the_lock_is_only_adopted_when_no_key_serves_the_model_asked_for(self):
        pool, _ = pool_of([
            row("lite", "voyage", KIND_EMBEDDING, locked="voyage-3.5-lite"),
            row("open", "voyage", KIND_EMBEDDING),
        ])
        self.assertIsNone(pool.locked_model_for(KIND_EMBEDDING, "voyage", "FREE", "voyage-3.5"))

    def test_the_selection_never_shows_the_key(self):
        pool, _ = pool_of([row("a")])
        selection = pool.select(KIND_LLM, "openai", "FREE", "m")
        self.assertNotIn("plain-", repr(selection))
        self.assertNotIn("plain-", str(selection))

    def test_pinned_takes_the_named_key_when_the_tier_allows(self):
        pool, _ = pool_of([row("paid", tier="PAID"), row("free", tier="FREE", locked="gpt-4o-mini")])
        self.assertIsNone(pool.pinned("paid", KIND_LLM, "openai", "FREE"))
        self.assertIsNone(pool.pinned("free", KIND_LLM, "anthropic", "FREE"))
        self.assertIsNone(pool.pinned("missing", KIND_LLM, "openai", "FREE"))
        selection = pool.pinned("free", KIND_LLM, "openai", "FREE", "gpt-5")
        self.assertEqual((selection.key_id, selection.model), ("free", "gpt-4o-mini"))

    def test_last_used_is_written_at_most_once_a_minute_per_key(self):
        clock = Clock()
        pool, dynamo = pool_of([row("a")], clock)
        for _ in range(3):
            pool.select(KIND_LLM, "openai", "FREE", "m")
        clock.t += 61
        pool.select(KIND_LLM, "openai", "FREE", "m")

        touches = [u for u in dynamo.updates if "#lastUsedAt" in u["ExpressionAttributeNames"]]
        self.assertEqual(len(touches), 2)
        self.assertEqual(touches[0]["ConditionExpression"], "attribute_exists(#keyId)")


class FailureTests(unittest.TestCase):
    def test_a_rate_limited_key_sits_out_the_cool_down(self):
        clock = Clock()
        pool, _ = pool_of([row("a"), row("b")], clock)
        pool.cool_down("a")

        self.assertEqual({pool.select(KIND_LLM, "openai", "FREE", "m").key_id for _ in range(3)}, {"b"})
        pool.cool_down("b")
        self.assertIsNone(pool.select(KIND_LLM, "openai", "FREE", "m"))
        clock.t += 31
        self.assertIsNotNone(pool.select(KIND_LLM, "openai", "FREE", "m"))

    def test_a_rejected_key_is_marked_invalid_conditionally_and_never_picked_again(self):
        pool, dynamo = pool_of([row("a", vendor="voyage", kind=KIND_EMBEDDING)])
        pool.entries(KIND_EMBEDDING)

        pool.report_rejected("a", "Rejected by the vendor during an embedding")

        self.assertIsNone(pool.select(KIND_EMBEDDING, "voyage", "FREE", "voyage-3.5"))
        status_change, bump = [u for u in dynamo.updates if "#lastUsedAt" not in u["ExpressionAttributeNames"]]
        self.assertEqual(status_change["Key"], {"keyId": {"S": "a"}})
        self.assertEqual(status_change["ConditionExpression"],
                         "attribute_exists(#keyId) AND #status IN (:active, :retiring)")
        values = status_change["ExpressionAttributeValues"]
        self.assertEqual(values[":invalid"], {"S": "INVALID"})
        self.assertEqual(values[":kindSort"], {"S": "voyage#INVALID#a"})
        self.assertEqual(values[":by"], {"S": "system"})
        self.assertEqual(bump["Key"], {"customerId": {"S": "SYSTEM#CACHE_VERSIONS"}})
        self.assertEqual(bump["ExpressionAttributeNames"], {"#attr": "cacheVersionSystemKeys"})

    def test_a_status_an_admin_changed_meanwhile_wins(self):
        pool, dynamo = pool_of([row("a")])
        pool.entries(KIND_LLM)
        dynamo.fail_update = True

        self.assertFalse(pool.mark_invalid("a", "Rejected"))
        self.assertEqual(len([u for u in dynamo.updates if u["TableName"] == "CustomerPreferences"]), 0)

    def test_the_local_rejection_outlasts_a_load_that_still_reads_the_key_as_active(self):
        clock = Clock()
        pool, dynamo = pool_of([row("a")], clock)
        pool.entries(KIND_LLM)
        dynamo.fail_update = True
        pool.report_rejected("a", "Rejected")
        clock.t += 61

        self.assertIsNone(pool.select(KIND_LLM, "openai", "FREE", "m"))
        clock.t += 120
        self.assertIsNotNone(pool.select(KIND_LLM, "openai", "FREE", "m"))

    def test_classify(self):
        self.assertEqual(classify_failure("Error code: 429 - Too Many Requests"), platform_keys.RATE_LIMITED)
        self.assertEqual(classify_failure("insufficient_quota"), platform_keys.RATE_LIMITED)
        self.assertEqual(classify_failure("401 Client Error: Unauthorized"), platform_keys.REJECTED)
        self.assertEqual(classify_failure("invalid x-api-key"), platform_keys.REJECTED)
        self.assertEqual(classify_failure("500 Internal Server Error"), platform_keys.OTHER)
        self.assertEqual(classify_failure(None), platform_keys.OTHER)


if __name__ == "__main__":
    unittest.main()
