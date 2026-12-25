"""The one versioning system (engine/items/versions.py, UA-612) against the
storage port in memory, with a stub adapter. The cases are the proxy's
VersioningServiceTest.

Run with `python -m unittest tests.test_items_versions`.
"""
import unittest

from items import versions
from items.common import Refused
from tests.items_support import MemoryStorage

ME = "cust-1"
TYPE = "stubs"


class StubAdapter:
    """An item kept in a dict: v3 "v3 text" published, readable by READER."""
    type = TYPE

    def __init__(self):
        self.items = {"ITEM-1": {"version": 3, "text": "v3 text", "owner": ME}}
        self.published_log = []
        self.discards = []

    def published(self, storage, account_id, item_id):
        item = self.items.get(item_id)
        if item is None or account_id not in (item["owner"], "READER"):
            return None
        return versions.Published(owner_id=item["owner"], version=item["version"], snapshot={"text": item["text"]},
                                  editable=account_id == item["owner"])

    def published_for_system(self, storage, account_id, item_id):
        item = self.items.get(item_id)
        return None if item is None else versions.Published(item["owner"], item["version"], {"text": item["text"]}, True)

    def normalize(self, snapshot):
        if not isinstance(snapshot, dict) or not isinstance(snapshot.get("text"), str):
            raise Refused(400, "VERSION_DRAFT_INVALID", problem="no text")
        return {"text": snapshot["text"]}

    def publish(self, storage, account_id, item_id, published, snapshot, version, *, author_id):
        self.items.setdefault(item_id, {"owner": account_id})
        self.items[item_id].update(version=version, text=snapshot["text"])
        self.published_log.append(snapshot["text"])
        return snapshot

    def render(self, storage, account_id, snapshot):
        return snapshot["text"]

    def discarded(self, storage, account_id, item_id, published):
        self.discards.append(item_id)
        self.items.pop(item_id, None)


def text(value):
    return {"text": value}


class VersioningTest(unittest.TestCase):
    def setUp(self):
        self.storage = MemoryStorage()
        self.stub = StubAdapter()
        self._saved = dict(versions.ADAPTERS)
        versions.register(self.stub)

    def tearDown(self):
        versions.ADAPTERS.clear()
        versions.ADAPTERS.update(self._saved)

    def save(self, base, rev, snapshot, who=ME, item="ITEM-1"):
        return versions.save_draft(self.storage, who, TYPE, item, {"baseVersion": base, "rev": rev, "snapshot": snapshot})

    def commit(self, rev, message=None, who=ME, item="ITEM-1"):
        return versions.commit_draft(self.storage, who, TYPE, item, {"rev": rev, "message": message})

    def refused(self, fn, *args, **kwargs) -> Refused:
        with self.assertRaises(Refused) as caught:
            fn(*args, **kwargs)
        return caught.exception

    def test_unknown_type_is_refused(self):
        e = self.refused(versions.draft, self.storage, ME, "nope", "ITEM-1")
        self.assertEqual((400, "VERSION_TYPE_UNKNOWN", {"type": "nope"}), (e.status, e.code, e.params))

    def test_a_draft_is_saved_normalized_and_a_stale_rev_is_refused(self):
        saved = self.save(3, None, {"text": "new", "extra": 1})
        self.assertEqual(1, saved["draft"]["rev"])
        self.assertEqual(text("new"), saved["snapshot"])
        self.assertEqual(409, self.refused(self.save, 3, None, text("other")).status)
        self.assertEqual("VERSION_DRAFT_CHANGED", self.refused(self.save, 3, None, text("other")).code)
        self.assertEqual(2, self.save(3, 1, text("other"))["draft"]["rev"])

    def test_an_invalid_snapshot_is_refused(self):
        e = self.refused(self.save, 3, None, {"nope": 1})
        self.assertEqual(("VERSION_DRAFT_INVALID", 400), (e.code, e.status))

    def test_the_version_from_before_the_system_is_recorded_once(self):
        self.save(3, None, text("new"))
        rows = versions.versions_of(self.storage, ME, TYPE, "ITEM-1")
        self.assertEqual([3], [r["version"] for r in rows])
        self.assertEqual("BASELINE", rows[0]["reason"])
        self.assertEqual("STUBS#ITEM-1", rows[0]["entityKey"])

    def test_commit_makes_the_next_version_publishes_it_and_ends_the_draft(self):
        self.save(3, None, text("v4 text"))
        self.assertEqual({"version": 4}, self.commit(1, "  Shorter intro  "))
        row = versions.get_version(self.storage, ME, TYPE, "ITEM-1", 4)
        self.assertEqual(["COMMITTED", "Shorter intro", ME], [row["reason"], row["message"], row["authorId"]])
        self.assertEqual(["v4 text"], self.stub.published_log)
        self.assertIsNone(versions.draft(self.storage, ME, TYPE, "ITEM-1")["draft"])

    def test_a_commit_from_a_draft_before_the_latest_version_is_refused(self):
        self.save(2, None, text("old base"))
        e = self.refused(self.commit, 1)
        self.assertEqual((409, "VERSION_CHANGED_SINCE_DRAFT", {"base": "2", "current": "3"}), (e.status, e.code, e.params))
        self.assertEqual([], self.stub.published_log)

    def test_a_commit_from_a_changed_draft_is_a_conflict(self):
        self.save(3, None, text("new"))
        self.assertEqual("VERSION_DRAFT_CHANGED", self.refused(self.commit, 7).code)

    def test_a_draft_with_no_changes_has_nothing_to_commit_and_is_dropped(self):
        self.save(3, None, text("v3 text"))
        e = self.refused(self.commit, 1)
        self.assertEqual((400, "VERSION_NOTHING_TO_COMMIT", {"version": "3"}), (e.status, e.code, e.params))
        self.assertIsNone(versions.get_draft(self.storage, ME, TYPE, "ITEM-1"))
        self.assertEqual("VERSION_NOTHING_TO_COMMIT", self.refused(self.commit, 1).code)

    def test_a_message_over_the_limit_is_refused(self):
        self.save(3, None, text("new"))
        e = self.refused(self.commit, 1, "x" * 501)
        self.assertEqual(("VERSION_MESSAGE_TOO_LONG", {"max": "500"}), (e.code, e.params))

    def test_restore_puts_an_old_version_into_the_draft_and_its_commit_says_so(self):
        self.save(3, None, text("v4 text"))
        self.commit(1)
        draft = versions.restore(self.storage, ME, TYPE, "ITEM-1", {"version": 3})
        self.assertEqual(text("v3 text"), draft["snapshot"])
        self.assertEqual((3, 4), (draft["draft"]["restoredFrom"], draft["draft"]["baseVersion"]))
        self.commit(draft["draft"]["rev"])
        row = versions.get_version(self.storage, ME, TYPE, "ITEM-1", 5)
        self.assertEqual(("RESTORED", {"restoredFrom": "3"}), (row["reason"], row["details"]))
        e = self.refused(versions.restore, self.storage, ME, TYPE, "ITEM-1", {"version": 9})
        self.assertEqual((404, "VERSION_NOT_FOUND"), (e.status, e.code))

    def test_history_lists_versions_newest_first_a_page_at_a_time_with_the_draft(self):
        self.save(3, None, text("v4 text"))
        self.commit(1)
        self.save(4, None, text("v5 text"))
        self.commit(1)
        self.save(5, None, text("draft"))
        first = versions.history(self.storage, ME, TYPE, "ITEM-1", limit=2)
        rest = versions.history(self.storage, ME, TYPE, "ITEM-1", before=first["nextBefore"], limit=2)
        self.assertEqual(5, first["publishedVersion"])
        self.assertEqual([5, 4], [v["version"] for v in first["versions"]])
        self.assertEqual(4, first["nextBefore"])
        self.assertEqual([3], [v["version"] for v in rest["versions"]])
        self.assertIsNone(rest["nextBefore"])
        self.assertEqual(5, first["draft"]["baseVersion"])
        self.assertEqual({"type", "entityId", "publishedVersion", "versions", "nextBefore", "draft"}, set(first))
        detail = versions.version(self.storage, ME, TYPE, "ITEM-1", 4)
        self.assertEqual("v4 text", detail["text"])
        self.assertEqual({"version", "createdAt", "authorId", "authorName", "reason", "message", "details"},
                         set(detail["summary"]))

    def test_a_reader_may_see_the_history_but_not_change_it_and_a_stranger_sees_nothing(self):
        self.assertEqual(3, versions.history(self.storage, "READER", TYPE, "ITEM-1")["publishedVersion"])
        self.assertIsNone(versions.history(self.storage, "READER", TYPE, "ITEM-1")["draft"])
        self.assertEqual(403, self.refused(self.save, 3, None, text("x"), who="READER").status)
        self.assertEqual("VERSION_NOT_EDITABLE",
                         self.refused(versions.restore, self.storage, "READER", TYPE, "ITEM-1", {"version": 3}).code)
        self.assertEqual(404, self.refused(versions.history, self.storage, "STRANGER", TYPE, "ITEM-1").status)

    def test_a_system_commit_skips_whose_item_it_is(self):
        self.assertEqual("VERSION_NOT_EDITABLE", self.refused(
            versions.commit, self.storage, "READER", TYPE, "ITEM-1", text("theirs"), author_id="READER",
            reason="COMMITTED").code)
        number = versions.commit_system(self.storage, ME, TYPE, "ITEM-1", text("re-rendered"), author_id="STRANGER",
                                        reason=versions.PART_UPDATED, details={"partId": "PRT-1"})
        self.assertEqual(4, number)
        row = versions.get_version(self.storage, ME, TYPE, "ITEM-1", 4)
        self.assertEqual(("PART_UPDATED", "STRANGER", ME), (row["reason"], row["authorId"], row["ownerId"]))

    def test_a_draft_from_before_part_rerenders_commits_onto_them(self):
        self.save(3, None, text("mine"))
        versions.commit_system(self.storage, ME, TYPE, "ITEM-1", text("re-rendered"), author_id=ME,
                               reason=versions.PART_UPDATED)
        self.assertTrue(versions.draft(self.storage, ME, TYPE, "ITEM-1")["rebaseable"])
        self.assertEqual({"version": 5}, self.commit(1))

    def test_commit_without_a_draft_creates_or_commits_nothing_when_unchanged(self):
        created = versions.commit(self.storage, ME, TYPE, "NEW", text("first"), author_id=ME, reason=versions.CREATED)
        self.assertEqual((1, True), (created["version"], created["committed"]))
        same = versions.commit(self.storage, ME, TYPE, "NEW", text("first"), author_id=ME, reason="COMMITTED")
        self.assertEqual((1, False), (same["version"], same["committed"]))
        self.assertEqual(["CREATED"], [r["reason"] for r in versions.versions_of(self.storage, ME, TYPE, "NEW")])

    def test_discarding_a_new_items_draft_discards_the_item(self):
        self.stub.items["DRAFTY"] = {"version": 0, "text": "", "owner": ME}
        started = versions.start_draft(self.storage, ME, TYPE, "DRAFTY", text("hello"))
        self.assertEqual((0, 1), (started["publishedVersion"], started["draft"]["rev"]))
        self.assertEqual("VERSION_DRAFT_CHANGED",
                         self.refused(versions.discard_draft, self.storage, ME, TYPE, "DRAFTY", "5").code)
        versions.discard_draft(self.storage, ME, TYPE, "DRAFTY", "1")
        self.assertEqual(["DRAFTY"], self.stub.discards)

    def test_the_first_commit_of_a_new_item_is_created(self):
        self.stub.items["DRAFTY"] = {"version": 0, "text": "", "owner": ME}
        versions.start_draft(self.storage, ME, TYPE, "DRAFTY", text("hello"))
        self.assertEqual({"version": 1}, self.commit(1, item="DRAFTY"))
        self.assertEqual("CREATED", versions.get_version(self.storage, ME, TYPE, "DRAFTY", 1)["reason"])


if __name__ == "__main__":
    unittest.main()
