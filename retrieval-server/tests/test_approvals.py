"""The pause-and-answer contract (graph.approvals) against tests/fixtures/hitl.

Every answer an app may send comes to the decision hitl_cases.json names;
anything that isn't a valid answer to the open request is a Reject. The
request builders reproduce the request fixtures, and the copies the proxy and
the iOS app test against are byte-identical to these.
"""
import json
import os
import unittest

from graph import approvals

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures", "hitl")
REPO = os.path.dirname(os.path.dirname(HERE))
COPIES = [
    os.path.join(REPO, "genai-proxy-server", "src", "test", "resources", "hitl"),
    os.path.join(REPO, "IOS App", "AI WrapperTests", "HitlFixtures"),
]


def _load(name: str):
    with open(os.path.join(FIXTURES, name)) as f:
        return json.load(f)


def _without_run_id(request: dict) -> dict:
    return {k: v for k, v in request.items() if k != "run_id"}


class TestReadAnswer(unittest.TestCase):
    def test_every_answer_comes_to_its_decision(self):
        for case in _load("hitl_cases.json")["decisions"]:
            with self.subTest(answer=case["answer"], request=case["request"]):
                answer = approvals.read_answer(_load(case["request"]), _load(case["answer"]))
                self.assertEqual(answer.decision, case["decision"])
                self.assertEqual(answer.note, case.get("note"))
                if case["decision"] == approvals.REJECT and case["answer"] not in (
                        "answer_reject.json", "answer_tool_reject.json"):
                    self.assertIsNotNone(answer.refused, "an invalid answer says why it was refused")

    def test_anything_but_an_object_is_a_reject(self):
        request = _load("request_approval_round1.json")
        for value in (None, "approve", ["approve"], 1, True):
            with self.subTest(value=value):
                self.assertEqual(approvals.read_answer(request, value).decision, approvals.REJECT)

    def test_the_run_running_out_of_time_is_no_reply(self):
        request = _load("request_approval_round1.json")
        self.assertEqual(approvals.read_answer(request, approvals.NO_REPLY_ANSWER).decision, approvals.NO_REPLY)

    def test_a_note_is_trimmed(self):
        request = _load("request_approval_round1.json")
        answer = approvals.read_answer(request, {"request_id": request["request_id"], "decision": "changes",
                                                 "note": "  Shorter, please.\n"})
        self.assertEqual(answer, approvals.Answer(approvals.CHANGES, "Shorter, please."))

    def test_a_note_at_the_limit_is_kept(self):
        request = _load("request_approval_round1.json")
        note = "x" * approvals.NOTE_MAX_CHARS
        answer = approvals.read_answer(request, {"request_id": request["request_id"], "decision": "changes", "note": note})
        self.assertEqual(answer.decision, approvals.CHANGES)


class TestRequests(unittest.TestCase):
    def test_the_builders_make_the_approval_fixtures(self):
        for name, round_, can_change in (("request_approval_round1.json", 1, True),
                                         ("request_approval_round2.json", 2, True),
                                         ("request_approval_last_round.json", 3, False)):
            with self.subTest(name=name):
                fixture = _load(name)
                built = approvals.approval_request(
                    node=fixture["node"], name="Approval", question="Send this email?",
                    shown_node=fixture["shown_node"], shown_name="Draft", content=fixture["content"],
                    round_=round_, max_rounds=3, can_change=can_change)
                self.assertEqual(built, _without_run_id(fixture))

    def test_the_builder_makes_the_tool_fixture_with_the_args_untouched(self):
        fixture = _load("request_tool_approval_call1_of2.json")
        built = approvals.tool_approval_request(
            node=fixture["node"], name="Tools", call_id=fixture["request_id"], tool="web_search",
            label="Web search", args=fixture["args"], index=1, count=2)
        self.assertEqual(built, _without_run_id(fixture))
        self.assertIs(built["args"], fixture["args"])

    def test_every_request_names_the_id_an_answer_must_carry(self):
        for name in sorted(os.listdir(FIXTURES)):
            if name.startswith("request_"):
                with self.subTest(name=name):
                    request = _load(name)
                    self.assertTrue(request.get("request_id"))
                    self.assertTrue(request.get("run_id"))


class TestCopies(unittest.TestCase):
    def test_the_proxy_and_ios_copies_are_byte_identical(self):
        names = sorted(n for n in os.listdir(FIXTURES) if n.endswith(".json"))
        for copy_dir in COPIES:
            if not os.path.isdir(copy_dir):
                self.skipTest(f"{copy_dir} isn't in this checkout")
            with self.subTest(copy=copy_dir):
                self.assertEqual(sorted(n for n in os.listdir(copy_dir) if n.endswith(".json")), names)
                for name in names:
                    with open(os.path.join(FIXTURES, name), "rb") as a, open(os.path.join(copy_dir, name), "rb") as b:
                        self.assertEqual(a.read(), b.read(), f"{name} differs in {copy_dir}")


if __name__ == "__main__":
    unittest.main()
