"""The instruction, part and versioning routes on the Mac's SQLite storage,
in-process (UA-612): what the web app's Instructions and Parts pages call as
This Mac, in the proxy's shapes (desktop-app's proxyShapes.json, key for key),
and the turn's read of an instruction's text."""
import json
import os
import unittest

from hosts.mac.tests.test_items_routes import SIGNED_IN, ItemRoutes

SHAPES = os.path.join(os.path.dirname(__file__), "..", "..", "..", "..", "desktop-app", "test", "facade", "handlers",
                      "fixtures", "proxyShapes.json")


def text(value):
    return {"type": "text", "text": value}


class InstructionRoutesTest(ItemRoutes):
    def shape(self, name, value, shape=None, at=None):
        """`value` has the recorded proxy shape's keys, all the way down."""
        if shape is None:
            if not os.path.exists(SHAPES):
                return
            with open(SHAPES, encoding="utf-8") as f:
                shape = json.load(f)[name]
        at = at or name
        if isinstance(shape, dict):
            self.assertIsInstance(value, dict, at)
            self.assertEqual(sorted(k for k in shape if not k.startswith("$")), sorted(value), at)
            for key, inner in shape.items():
                if not key.startswith("$"):
                    self.shape(name, value[key], inner, f"{at}.{key}")
        elif isinstance(shape, list) and len(shape) == 1:
            for i, item in enumerate(value or []):
                self.shape(name, item, shape[0], f"{at}[{i}]")

    def ok(self, method, path, **kw):
        answer = self.call(method, path, **kw)
        self.assertEqual(200, answer.status_code, answer.text)
        return answer.json()

    def commit_part(self, part_id, new_text):
        draft = self.ok("GET", f"/versioning/parts/{part_id}/draft")
        saved = self.ok("PUT", f"/versioning/parts/{part_id}/draft", json={
            "baseVersion": draft["publishedVersion"], "rev": None, "snapshot": {"name": "Tone", "text": new_text}})
        self.shape("itemDraft", saved)
        self.shape("versionDraftSummary", saved["draft"])
        committed = self.ok("POST", f"/versioning/parts/{part_id}/commit", json={"rev": saved["draft"]["rev"],
                                                                                 "message": "Kinder"})
        self.shape("commit", committed)
        return committed["version"]

    def test_the_instructions_and_parts_pages_as_this_mac(self):
        part = self.ok("POST", "/part", json={"name": "Tone", "text": "Be kind."})
        self.shape("part", part)
        made = self.ok("POST", "/instruction", json={"instructionName": "Reviewer", "blocks": [
            text("Review the diff."), {"type": "part", "partId": part["id"], "version": None}]})
        self.shape("instruction", made)
        self.assertEqual("Review the diff.\n\nBe kind.", made["instruction"])
        listed = self.ok("GET", "/instructions")
        self.shape("instructions", listed)
        self.assertEqual([made["id"]], [i["id"] for i in listed["instructions"]])

        self.assertEqual(2, self.commit_part(part["id"], "Be very kind."))
        latest = self.ok("GET", f"/instruction/version?instructionId={made['id']}&version=2")
        self.assertEqual("Review the diff.\n\nBe very kind.", latest["instruction"])
        self.assertEqual("Review the diff.\n\nBe very kind.", self.store.instruction_text(made["id"], None))
        self.assertEqual("Review the diff.\n\nBe kind.", self.store.instruction_text(made["id"], 1))

        history = self.ok("GET", f"/versioning/instructions/{made['id']}/versions?limit=1")
        self.shape("versionHistory", history)
        self.assertEqual((2, "PART_UPDATED", 2), (history["publishedVersion"], history["versions"][0]["reason"],
                                                  history["nextBefore"]))
        detail = self.ok("GET", f"/versioning/instructions/{made['id']}/versions/1")
        self.shape("versionDetail", detail)
        self.assertEqual("Reviewer\n\nReview the diff.\n\nBe kind.", detail["text"])
        part_history = self.ok("GET", f"/versioning/parts/{part['id']}/versions")
        self.assertEqual(("COMMITTED", "Kinder"), (part_history["versions"][0]["reason"],
                                                   part_history["versions"][0]["message"]))

        parts_page = self.ok("GET", "/parts")
        self.shape("parts", parts_page)
        self.assertEqual([(part["id"], 2)], [(p["id"], p["version"]) for p in parts_page["parts"]])
        self.assertEqual("Be kind.", self.ok("GET", f"/parts/{part['id']}/version?version=1")["text"])
        followers = self.ok("GET", f"/parts/{part['id']}/followers")
        self.shape("partFollowers", followers)
        self.assertEqual([made["id"]], [f["instructionId"] for f in followers["followers"]])

        in_use = self.call("DELETE", f"/parts/{part['id']}")
        self.assertEqual((409, {"code": "PART_IN_USE", "params": {"names": "Reviewer", "count": "1", "blocking": "0"}}),
                         (in_use.status_code, in_use.json()))
        self.assertEqual(204, self.call("DELETE", f"/parts/{part['id']}?freezeOwn=true").status_code)
        self.assertEqual("PART_NOT_FOUND", self.call("GET", f"/parts/{part['id']}").json()["code"])
        frozen = self.ok("GET", "/instructions")["instructions"][0]
        self.assertEqual((3, [text("Review the diff.\n\nBe very kind.")]), (frozen["version"], frozen["blocks"]))

    def test_a_new_instruction_drafts_commits_restores_and_deletes(self):
        created = self.ok("POST", "/instruction/draft", json={"name": "Half done"})
        self.shape("createdDraft", created)
        iid = created["id"]
        first = self.ok("GET", "/instructions")["instructions"][0]
        self.assertEqual((iid, 0), (first["id"], first["version"]))
        draft = self.ok("GET", f"/versioning/instructions/{iid}/draft")
        saved = self.ok("PUT", f"/versioning/instructions/{iid}/draft", json={
            "baseVersion": 0, "rev": draft["draft"]["rev"], "snapshot": {"name": "Half done", "blocks": [text("One.")]}})
        self.assertEqual({"version": 1}, self.ok("POST", f"/versioning/instructions/{iid}/commit",
                                                 json={"rev": saved["draft"]["rev"]}))
        changed = self.call("PUT", f"/versioning/instructions/{iid}/draft", json={
            "baseVersion": 1, "rev": 5, "snapshot": {"name": "Half done", "blocks": [text("Two.")]}})
        self.assertEqual((409, "VERSION_DRAFT_CHANGED"), (changed.status_code, changed.json()["code"]))
        saved = self.ok("PUT", f"/versioning/instructions/{iid}/draft", json={
            "baseVersion": 1, "snapshot": {"name": "Half done", "blocks": [text("Two.")]}})
        self.ok("POST", f"/versioning/instructions/{iid}/commit", json={"rev": saved["draft"]["rev"]})
        restored = self.ok("POST", f"/versioning/instructions/{iid}/restore", json={"version": 1})
        self.assertEqual(([text("One.")], 1), (restored["snapshot"]["blocks"], restored["draft"]["restoredFrom"]))
        nothing = self.call("POST", f"/versioning/instructions/{iid}/commit", json={"rev": 99})
        self.assertEqual((409, "VERSION_DRAFT_CHANGED"), (nothing.status_code, nothing.json()["code"]))
        discarded = self.ok("DELETE", f"/versioning/instructions/{iid}/draft?rev={restored['draft']['rev']}")
        self.assertIsNone(discarded["draft"])
        self.assertEqual({"status": "success"}, self.ok("DELETE", f"/instruction/{iid}"))
        self.assertEqual([], self.ok("GET", "/instructions")["instructions"])
        self.assertIsNone(self.store.instruction_text(iid, None))

    def test_a_new_parts_draft_and_its_discard(self):
        created = self.ok("POST", "/part/draft", json={"name": "New"})
        listed = self.ok("GET", "/parts")["parts"]
        self.assertEqual([(created["id"], 0)], [(p["id"], p["version"]) for p in listed])
        unnamed = self.call("DELETE", f"/versioning/parts/{created['id']}/draft")
        self.assertEqual((409, "VERSION_DRAFT_CHANGED"), (unnamed.status_code, unnamed.json()["code"]))
        rev = self.ok("GET", f"/versioning/parts/{created['id']}/draft")["draft"]["rev"]
        self.ok("DELETE", f"/versioning/parts/{created['id']}/draft?rev={rev}")
        self.assertEqual([], self.ok("GET", "/parts")["parts"])

    def test_usage_recent_and_templates(self):
        made = self.ok("POST", "/instruction", json={"instruction": "Hi."})
        self.turn_rows("local", "chat-1", title="Trip")
        self.store.put_item("local", "Message", {"messageId": "chat-1-u2", "conversationId": "chat-1", "role": "user",
                                                 "text": "Again", "instructionId": made["id"], "instructionVersion": "1",
                                                 "createdAt": "2026-12-01T00:00:00Z"})
        used = self.ok("GET", f"/instruction/{made['id']}/usage")
        self.shape("instructionUsage", used)
        self.assertEqual((1, [{"conversationId": "chat-1", "title": "Trip", "firstUsedAt": "2026-12-01T00:00:00Z"}]),
                         (used["usageCount"], used["conversations"]))
        self.assertEqual([made["id"]], [i["id"] for i in self.ok("GET", "/instructions/recent?limit=3")["instructions"]])
        self.assertEqual("INSTRUCTION_NOT_FOUND", self.call("GET", "/instruction/INS-nope/usage").json()["code"])
        self.assertIsInstance(self.ok("GET", "/instructions/templates")["instructions"], list)

    def test_a_partitions_instructions_are_its_own(self):
        made = self.ok("POST", "/instruction", json={"instruction": "Mine."})
        self.assertEqual([], self.ok("GET", "/instructions", identity=SIGNED_IN)["instructions"])
        self.assertEqual("INSTRUCTION_VERSION_NOT_FOUND", self.call(
            "GET", f"/instruction/version?instructionId={made['id']}&version=1", identity=SIGNED_IN).json()["code"])

    def test_what_the_cloud_answers_is_left_to_the_app_and_refusals_are_codes(self):
        # /parts/search and /instructions/search are routes/search.py's (test_search.py).
        for method, path in (("GET", "/parts/shared?partId=p"), ("POST", "/parts/share"),
                             ("DELETE", "/parts/share?partId=p&targetCustomerId=t"), ("GET", "/parts?scope=library"),
                             ("GET", "/versioning/memories/MEM-1/draft"),
                             ("POST", "/instruction/share"), ("DELETE", "/instruction/share?instructionId=i"),
                             ("GET", "/instruction/shared?instructionId=i")):
            answer = self.call(method, path)
            self.assertEqual((404, {"code": "ENGINE_ROUTE_UNKNOWN"}), (answer.status_code, answer.json()), path)
        unknown = self.call("GET", "/versioning/bogus/x/draft")
        self.assertEqual((400, {"code": "VERSION_TYPE_UNKNOWN", "params": {"type": "bogus"}}),
                         (unknown.status_code, unknown.json()))
        self.assertEqual((404, "VERSION_ITEM_NOT_FOUND"), (lambda r: (r.status_code, r.json()["code"]))(
            self.call("GET", "/versioning/instructions/INS-nope/versions")))
        self.assertEqual((400, "INSTRUCTION_ID_OR_VERSION_INVALID"), (lambda r: (r.status_code, r.json()["code"]))(
            self.call("GET", "/instruction/version?instructionId=x")))
        self.assertEqual((400, "PART_SCOPE_UNKNOWN"), (lambda r: (r.status_code, r.json()["code"]))(
            self.call("GET", "/parts?scope=nope")))


if __name__ == "__main__":
    unittest.main()
