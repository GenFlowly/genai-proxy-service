"""The Macs' usage goes up as deltas (UA-639): only what a rollup row gained
since the cloud took it, each delta numbered; a lost reply re-sends the same
numbers and the cloud counts them once; This Mac's rows never go. Against the
fake sync server. Run with `python -m unittest hosts.mac.tests.test_sync_usage`."""
import json
import unittest

from hosts.mac.sync import usage
from hosts.mac.sync.engine import BACKOFF_MS, CODES, DEBOUNCE_MS
from hosts.mac.tests import sandbox
from hosts.mac.tests.test_sync import P, RUNNER, SyncTest
from turn_semantics.turn import PortTurnStore

load_tests = sandbox.whole_module(__name__)

GPT = "2026-12-24#llm#OPENAI#gpt-5"
CLAUDE = "2026-12-24#llm#CLAUDE#claude-4"


def rollup(key: str, **add) -> dict:
    _, _, vendor, model = key.split("#", 3)
    return {"key": key, "vendor": vendor, "model": model, "add": add}


class UsageSyncTest(SyncTest):
    def setUp(self):
        super().setUp()
        self.turns = PortTurnStore(self.h.storage)

    def usage_pushes(self) -> list[list[dict]]:
        return [p["usage"] for p in self.h.server.pushes if "usage" in p]

    def marks(self) -> dict:
        rows = self.h.state.db.conn().execute("SELECT usage_date, sent, seq, inflight FROM usage_sync WHERE account_id = ?", (P,)).fetchall()
        return {r["usage_date"]: {"sent": json.loads(r["sent"]), "seq": r["seq"], "inflight": r["inflight"] and json.loads(r["inflight"])} for r in rows}

    async def test_only_what_a_row_gained_goes_each_numbered_and_the_cloud_adds_it_once(self):
        h = self.h
        self.turns.add_usage(P, [rollup(GPT, requestCount=1, inputTokens=10, outputTokens=5, costUsd=0.5)])
        self.turns.add_usage(P, [rollup(GPT, requestCount=1, inputTokens=20, outputTokens=5, costUsd=0.25)])
        h.sign_in()
        await h.synced()

        self.assertEqual(self.usage_pushes(), [[{"seq": 1, "usageDate": GPT, "counters": {"costUsd": 0.75, "inputTokens": 30, "outputTokens": 10, "requestCount": 2}}]])
        self.assertEqual(h.server.usage[GPT], {"usageDate": GPT, "category": "llm", "vendor": "OPENAI", "dim3": "gpt-5",
                                               "costUsd": 0.75, "inputTokens": 30, "outputTokens": 10, "requestCount": 2})
        self.assertEqual(h.server.usage_seq[RUNNER], 1)
        self.assertEqual(self.marks()[GPT], {"sent": {"costUsd": 0.75, "inputTokens": 30, "outputTokens": 10, "requestCount": 2}, "seq": None, "inflight": None})
        self.assertEqual(h.state.get(P)["usage_seq"], 1)

        self.turns.add_usage(P, [rollup(GPT, requestCount=1, inputTokens=1, outputTokens=1, costUsd=0.05, **{"extra.cachedTokens": 7}),
                                 rollup(CLAUDE, requestCount=1, inputTokens=100, outputTokens=50)])
        await h.settle()
        self.assertIn(DEBOUNCE_MS, h.timers.pending(), "a turn's usage makes a sync due like any write")
        await h.timers.advance(DEBOUNCE_MS)
        await h.synced()

        self.assertEqual(self.usage_pushes()[-1], [
            {"seq": 2, "usageDate": CLAUDE, "counters": {"inputTokens": 100, "outputTokens": 50, "requestCount": 1}},
            {"seq": 3, "usageDate": GPT, "counters": {"costUsd": 0.05, "extra.cachedTokens": 7, "inputTokens": 1, "outputTokens": 1, "requestCount": 1}},
        ])
        self.assertEqual((h.server.usage[GPT]["inputTokens"], h.server.usage[GPT]["requestCount"], h.server.usage[GPT]["extra.cachedTokens"]), (31, 3, 7))
        self.assertAlmostEqual(h.server.usage[GPT]["costUsd"], 0.8)
        self.assertEqual(h.server.usage[CLAUDE]["inputTokens"], 100)
        self.assertEqual(h.server.usage_seq[RUNNER], 3)
        self.assertTrue(all(m["seq"] is None for m in self.marks().values()), "every delta settled")

        await h.client.sync_now()
        await h.synced()
        self.assertEqual(len(self.usage_pushes()), 2, "nothing gained, nothing goes")

    async def test_a_lost_reply_re_sends_the_same_numbers_and_the_cloud_counts_them_once(self):
        h = self.h
        self.turns.add_usage(P, [rollup(GPT, requestCount=1, inputTokens=10)])
        h.server.lose_replies = 1
        h.sign_in()
        await h.synced()

        self.assertEqual((h.status()["phase"], h.status()["lastError"]), ("offline", CODES["UNREACHABLE"]))
        self.assertEqual(h.server.usage[GPT]["inputTokens"], 10, "the server applied the push whose reply was lost")
        self.assertEqual(self.marks()[GPT]["seq"], 1, "the delta stays in flight")
        self.turns.add_usage(P, [rollup(GPT, requestCount=1, inputTokens=5)])
        await h.timers.advance(BACKOFF_MS[0])
        await h.synced()

        self.assertEqual(self.usage_pushes(), [
            [{"seq": 1, "usageDate": GPT, "counters": {"inputTokens": 10, "requestCount": 1}}],
            [{"seq": 1, "usageDate": GPT, "counters": {"inputTokens": 10, "requestCount": 1}}],
            [{"seq": 2, "usageDate": GPT, "counters": {"inputTokens": 5, "requestCount": 1}}],
        ], "the same number with the same delta first; what came in meanwhile follows under the next number")
        self.assertEqual((h.server.usage[GPT]["inputTokens"], h.server.usage[GPT]["requestCount"]), (15, 2), "the first delta counted once")
        self.assertEqual(self.marks()[GPT], {"sent": {"inputTokens": 15, "requestCount": 2}, "seq": None, "inflight": None})

        await h.client.sync_now()
        await h.synced()
        self.assertEqual(len(self.usage_pushes()), 3, "nothing gained, nothing goes")

    async def test_a_refused_row_is_dropped_and_this_macs_rows_never_go(self):
        h = self.h
        self.turns.add_usage("local", [rollup(GPT, requestCount=1, inputTokens=10)])
        h.storage.put_item(P, usage.TABLE, {"usageDate": "not a rollup key", "category": "llm", "vendor": "X", "dim3": "y", "requestCount": 1})
        h.sign_in()
        await h.synced()
        await h.client.sync_now()
        await h.synced()

        self.assertEqual([r["code"] for r in h.server.refusals], ["SYNC_BAD_ROW"])
        self.assertEqual(len(self.usage_pushes()), 1, "a refused row is settled, not sent again")
        self.assertEqual(h.server.usage, {}, "nothing of This Mac's")
        self.assertEqual(h.status()["phase"], "idle")


if __name__ == "__main__":
    unittest.main()
