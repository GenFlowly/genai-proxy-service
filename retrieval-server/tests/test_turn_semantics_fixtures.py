"""
The Kotlin proxy's turn semantics as fixtures the engine must meet (UA-588).

The fixtures live with the proxy's tests
(genai-proxy-server/src/test/resources/turn-semantics) and its
contract/TurnSemanticsFixturesTest holds them against the Kotlin code they
were taken from. This suite runs the same files against the engine, so while
both paths are live a change to either side fails the other's suite.

Until the semantics move into the engine (UA-584..587) the engine's side is a
stub that raises, and each family is an expected failure. A family whose
implementation lands passes, unittest reports an unexpected success, and the
suite fails until its expectedFailure goes: that is the switch-over.

Run with `python -m unittest tests.test_turn_semantics_fixtures` from
retrieval-server, with the whole repository present.
"""
import json
import pathlib
import unittest

FIXTURES = (pathlib.Path(__file__).resolve().parents[2]
            / "genai-proxy-server" / "src" / "test" / "resources" / "turn-semantics")
FAMILIES = ("frames", "scrub", "cost", "context_estimate", "context_window")


def load(family: str) -> dict:
    return json.loads((FIXTURES / f"{family}.json").read_text(encoding="utf-8"))


class Engine:
    """Where each family's engine implementation plugs in."""

    @staticmethod
    def frames(chunks: list[dict], done: dict | None) -> list[str]:
        raise NotImplementedError("the frame protocol moves into the engine in UA-584")

    @staticmethod
    def scrub(chunk: dict) -> dict:
        raise NotImplementedError("the vendor-detail scrub moves into the engine in UA-584")

    @staticmethod
    def turn_cost(catalog: dict, case: dict) -> dict:
        raise NotImplementedError("per-message cost moves into the engine in UA-586")

    @staticmethod
    def estimate(case: dict, kind: str):
        raise NotImplementedError("the context estimate moves into the engine in UA-585")

    @staticmethod
    def context_window(settings: dict, case: dict) -> dict:
        raise NotImplementedError("the context window moves into the engine in UA-585")


class FixturesPresentTest(unittest.TestCase):
    """Runs today: the files exist, parse and have cases, so a moved or
    emptied fixture can't pass as an expected failure."""

    def test_every_family_has_cases(self):
        for family in FAMILIES:
            with self.subTest(family=family):
                data = load(family)
                self.assertTrue(data.get("about"))
                cases = sum(len(data.get(k) or []) for k in ("cases", "of", "budget", "measurable"))
                self.assertGreater(cases, 0)


class TurnSemanticsFixturesTest(unittest.TestCase):

    def _close(self, want, got, label):
        if want is None:
            self.assertIsNone(got, label)
        else:
            self.assertIsNotNone(got, label)
            self.assertAlmostEqual(want, got, delta=1e-9, msg=label)

    @unittest.expectedFailure
    def test_frames(self):
        for case in load("frames")["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(case["frames"], Engine.frames(case["chunks"], case.get("done")))

    @unittest.expectedFailure
    def test_scrub(self):
        for case in load("scrub")["cases"]:
            with self.subTest(case["name"]):
                got, want = Engine.scrub(case["chunk"]), case["expect"]
                if want["kind"] == "activity":
                    self.assertEqual(json.loads(want["json"]), json.loads(got["json"]))
                else:
                    self.assertEqual(want, got)

    @unittest.expectedFailure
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

    @unittest.expectedFailure
    def test_context_estimate(self):
        data = load("context_estimate")
        for kind in ("of", "budget", "measurable"):
            for case in data[kind]:
                with self.subTest(f"{kind}: {case['name']}"):
                    self.assertEqual(case["expect"], Engine.estimate(case, kind))

    @unittest.expectedFailure
    def test_context_window(self):
        data = load("context_window")
        for case in data["cases"]:
            with self.subTest(case["name"]):
                got, want = Engine.context_window(data["settings"], case), case["expect"]
                for key, value in want.items():
                    self.assertEqual(value, got.get(key), key)


if __name__ == "__main__":
    unittest.main()
