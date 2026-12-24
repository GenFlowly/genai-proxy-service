"""
The Kotlin proxy's turn semantics as fixtures the engine must meet (UA-588).

The fixtures live with the proxy's tests
(genai-proxy-server/src/test/resources/turn-semantics) and its
contract/TurnSemanticsFixturesTest holds them against the Kotlin code they
were taken from. This suite runs the same files against the engine, so while
both paths are live a change to either side fails the other's suite.

A family whose engine implementation hasn't landed yet is marked
`@unittest.expectedFailure` with a stub that raises; once it lands, unittest
reports an unexpected success until the marker goes. Every family here runs
against engine/turn_semantics now.

Run with `python -m unittest tests.test_turn_semantics_fixtures` from
retrieval-server, with the whole repository present.
"""
import json
import pathlib
import unittest

FIXTURES = (pathlib.Path(__file__).resolve().parents[2]
            / "genai-proxy-server" / "src" / "test" / "resources" / "turn-semantics")
FAMILIES = ("frames", "scrub", "cost", "context_estimate", "context_window", "ids", "message_rows")


def load(family: str) -> dict:
    return json.loads((FIXTURES / f"{family}.json").read_text(encoding="utf-8"))


class Engine:
    """Each family's engine implementation (engine/turn_semantics)."""

    @staticmethod
    def frames(chunks: list[dict], done: dict | None) -> list[str]:
        from turn_semantics import frames
        return frames.frames(chunks, done)

    @staticmethod
    def scrub(chunk: dict) -> dict:
        from turn_semantics.scrub import scrub
        return scrub(chunk)

    @staticmethod
    def turn_cost(catalog: dict, case: dict) -> dict:
        from turn_semantics.cost import turn_cost
        from turn_semantics.ids import vendor_name

        table = {}
        for key, rates in catalog.items():
            vendor, model = key.split("/", 1)
            table[(vendor_name(vendor), model)] = rates

        def rates(vendor, model):
            return table.get((vendor_name(vendor), model))

        return turn_cost(rates, case["vendor"], case["model"], case["usage"],
                         case.get("reasoning_tokens"), case["by_model"])

    @staticmethod
    def estimate(case: dict, kind: str):
        from turn_semantics import context
        if kind == "of":
            message = {"text": "x" * case.get("text_chars", 0),
                       "toolCallsJson": "x" * case["tool_calls_chars"] if "tool_calls_chars" in case else None,
                       "toolResultsJson": "x" * case["tool_results_chars"] if "tool_results_chars" in case else None,
                       "attachments": [{"mediaType": t} for t in case.get("media_types") or []]}
            return context.estimate(message, current=case.get("current", False))
        if kind == "budget":
            return context.budget(case.get("max_input_tokens"), case["max_output_tokens"],
                                  "x" * case.get("system_prompt_chars", 0), case["snapshot_cap_tokens"], case.get("cap"))
        return context.measurable("x" * case.get("text_chars", 0),
                                  "x" * case["tool_results_chars"] if "tool_results_chars" in case else None,
                                  case.get("images", 0))

    @staticmethod
    def context_window(settings: dict, case: dict) -> dict:
        from turn_semantics import context

        def message(mid, role, previous, chars=400, snapshot=False, forked_from=None):
            return {"messageId": mid, "role": role, "text": "x" * chars, "previousMessageId": previous,
                    "contextSnapshot": snapshot, "forkedFromMessageId": forked_from, "customerId": "cust-1"}

        messages, snapshots = {}, {}
        for branch in case.get("branches") or []:
            prefix, marked, previous = branch.get("prefix", ""), set(branch.get("snapshots") or []), branch.get("from")
            for t in range(1, branch["count"] + 1):
                messages[f"{prefix}u{t}"] = message(f"{prefix}u{t}", "user", previous)
                messages[f"{prefix}a{t}"] = message(f"{prefix}a{t}", "assistant", f"{prefix}u{t}", snapshot=t in marked)
                if t in marked:
                    snapshots[f"{prefix}a{t}"] = {
                        "replyId": f"{prefix}a{t}", "turn": t, "authors": ["cust-1"],
                        "turns": {n: {"user": f"{prefix}u{n}", "reply": f"{prefix}a{n}"} for n in range(1, t + 1)}}
                previous = f"{prefix}a{t}"
        for m in case.get("messages") or []:
            messages[m["id"]] = message(m["id"], m["role"], m.get("previous"), forked_from=m.get("forked_from"))
        for gone in case.get("remove_snapshots") or []:
            snapshots.pop(gone, None)
        overrides = case.get("settings") or {}
        window = context.build(
            case.get("reply"), message("now", "user", case.get("reply"), chars=40),
            context.Settings(enabled=overrides.get("enabled", True), turns_per_snapshot=settings["turns_per_snapshot"],
                             summarize_at_percent=settings["summarize_at_percent"]),
            case.get("budget"), messages.get, snapshots.get)
        ids = [m["messageId"] for m in window.messages]
        out = {
            "pinned_turn": (window.pinned or {}).get("turn"),
            "message_count": len(ids),
            "message_ids_first": ids[0],
            "message_ids_last": ids[-1],
            "last_turn": window.last_turn,
            "turns_since_snapshot": window.turns_since_snapshot,
            "excluded_message_ids": window.excluded_message_ids(),
            "turn_keys": sorted(window.turn_ids()),
            "payload_null": window.payload("conv-1") is None,
        }
        prefix = case["expect"].get("no_message_prefix")
        if prefix:
            out["no_message_prefix"] = prefix if not any(i.startswith(prefix) for i in ids) else None
        return out


class FixturesPresentTest(unittest.TestCase):
    """Runs today: the files exist, parse and have cases, so a moved or
    emptied fixture can't pass as an expected failure."""

    def test_every_family_has_cases(self):
        for family in FAMILIES:
            with self.subTest(family=family):
                data = load(family)
                self.assertTrue(data.get("about"))
                cases = sum(len(data.get(k) or []) for k in ("cases", "of", "budget", "measurable", "user", "response"))
                self.assertGreater(cases, 0)


class TurnSemanticsFixturesTest(unittest.TestCase):

    def _close(self, want, got, label):
        if want is None:
            self.assertIsNone(got, label)
        else:
            self.assertIsNotNone(got, label)
            self.assertAlmostEqual(want, got, delta=1e-9, msg=label)

    def test_frames(self):
        for case in load("frames")["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(case["frames"], Engine.frames(case["chunks"], case.get("done")))

    def test_scrub(self):
        for case in load("scrub")["cases"]:
            with self.subTest(case["name"]):
                got, want = Engine.scrub(case["chunk"]), case["expect"]
                if want["kind"] == "activity":
                    self.assertEqual(json.loads(want["json"]), json.loads(got["json"]))
                else:
                    self.assertEqual(want, got)

    def test_cost(self):
        data = load("cost")
        for case in data["cases"]:
            with self.subTest(case["name"]):
                got, want = Engine.turn_cost(data["catalog"], case), case["expect"]
                for key in ("cost_usd", "reasoning_cost_usd"):
                    if key in want:
                        self._close(want[key], got.get(key), key)
                if "shares" in want:
                    self.assertEqual(len(want["shares"]), len(got["shares"]))
                    for w, g in zip(want["shares"], got["shares"]):
                        self.assertEqual((w["vendor"], w["model"], w.get("input_tokens", 0), w.get("output_tokens", 0)),
                                         (g["vendor"], g["model"], g.get("input_tokens", 0), g.get("output_tokens", 0)))
                        self._close(w.get("cost_usd"), g.get("cost_usd"), "share cost")

    def test_context_estimate(self):
        data = load("context_estimate")
        for kind in ("of", "budget", "measurable"):
            for case in data[kind]:
                with self.subTest(f"{kind}: {case['name']}"):
                    self.assertEqual(case["expect"], Engine.estimate(case, kind))

    def test_context_window(self):
        data = load("context_window")
        for case in data["cases"]:
            with self.subTest(case["name"]):
                got, want = Engine.context_window(data["settings"], case), case["expect"]
                for key, value in want.items():
                    self.assertEqual(value, got.get(key), key)

    def test_ids(self):
        from turn_semantics import ids
        data = load("ids")
        for case in data["user"]:
            with self.subTest(case["name"]):
                self.assertEqual(case["expect"], ids.user_message_id(
                    case["conversation_id"], case["prompt"], case["previous"], case["attachments"], case["tool_calls"]))
        for case in data["response"]:
            with self.subTest(case["name"]):
                self.assertEqual(case["expect"], ids.response_message_id(case["user_message_id"], case["vendor"]))

    def test_message_rows(self):
        from decimal import Decimal

        from turn_semantics.rows import message_item

        def normalized(value, key=None):
            if key == "usageByModelJson":
                return normalized(json.loads(value))
            if isinstance(value, dict):
                return {k: normalized(v, k) for k, v in value.items()}
            if isinstance(value, list):
                return [normalized(v) for v in value]
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return value
            return Decimal(str(value)).normalize()

        for case in load("message_rows")["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(normalized(case["item"]), normalized(message_item(case["message"])))


if __name__ == "__main__":
    unittest.main()
