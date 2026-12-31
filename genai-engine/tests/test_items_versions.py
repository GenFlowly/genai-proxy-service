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

    def rev(self, item="ITEM-1"):
        """The number of the draft's last save, as the page has it from the answer."""
        return versions.draft(self.storage, ME, TYPE, item)["draft"]["rev"]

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
        self.assertEqual(text("new"), saved["snapshot"])
        self.assertEqual(409, self.refused(self.save, 3, None, text("other")).status)
        self.assertEqual("VERSION_DRAFT_CHANGED", self.refused(self.save, 3, None, text("other")).code)
        rev = saved["draft"]["rev"]
        self.assertNotEqual(rev, self.save(3, rev, text("other"))["draft"]["rev"])
        self.assertEqual("VERSION_DRAFT_CHANGED", self.refused(self.save, 3, rev, text("late")).code)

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
        self.assertEqual({"version": 4}, self.commit(self.rev(), "  Shorter intro  "))
        row = versions.get_version(self.storage, ME, TYPE, "ITEM-1", 4)
        self.assertEqual(["COMMITTED", "Shorter intro", ME], [row["reason"], row["message"], row["authorId"]])
        self.assertEqual(["v4 text"], self.stub.published_log)
        self.assertIsNone(versions.draft(self.storage, ME, TYPE, "ITEM-1")["draft"])

    def test_a_commit_from_a_draft_before_the_latest_version_is_refused(self):
        self.save(2, None, text("old base"))
        e = self.refused(self.commit, self.rev())
        self.assertEqual((409, "VERSION_CHANGED_SINCE_DRAFT", {"base": "2", "current": "3"}), (e.status, e.code, e.params))
        self.assertEqual([], self.stub.published_log)

    def test_a_commit_from_a_changed_draft_is_a_conflict(self):
        self.save(3, None, text("new"))
        self.assertEqual("VERSION_DRAFT_CHANGED", self.refused(self.commit, 7).code)

    def test_a_draft_with_no_changes_has_nothing_to_commit_and_is_dropped(self):
        self.save(3, None, text("v3 text"))
        e = self.refused(self.commit, self.rev())
        self.assertEqual((400, "VERSION_NOTHING_TO_COMMIT", {"version": "3"}), (e.status, e.code, e.params))
        self.assertIsNone(versions.get_draft(self.storage, ME, TYPE, "ITEM-1"))
        self.assertEqual("VERSION_NOTHING_TO_COMMIT", self.refused(self.commit, 1).code)

    def test_a_message_over_the_limit_is_refused(self):
        self.save(3, None, text("new"))
        e = self.refused(self.commit, self.rev(), "x" * 501)
        self.assertEqual(("VERSION_MESSAGE_TOO_LONG", {"max": "500"}), (e.code, e.params))

    def test_restore_puts_an_old_version_into_the_draft_and_its_commit_says_so(self):
        self.save(3, None, text("v4 text"))
        self.commit(self.rev())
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
        self.commit(self.rev())
        self.save(4, None, text("v5 text"))
        self.commit(self.rev())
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
        self.assertEqual({"version": 5}, self.commit(self.rev()))

    def test_commit_without_a_draft_creates_or_commits_nothing_when_unchanged(self):
        created = versions.commit(self.storage, ME, TYPE, "NEW", text("first"), author_id=ME, reason=versions.CREATED)
        self.assertEqual((1, True), (created["version"], created["committed"]))
        same = versions.commit(self.storage, ME, TYPE, "NEW", text("first"), author_id=ME, reason="COMMITTED")
        self.assertEqual((1, False), (same["version"], same["committed"]))
        self.assertEqual(["CREATED"], [r["reason"] for r in versions.versions_of(self.storage, ME, TYPE, "NEW")])

    def test_discarding_a_new_items_draft_discards_the_item(self):
        self.stub.items["DRAFTY"] = {"version": 0, "text": "", "owner": ME}
        started = versions.start_draft(self.storage, ME, TYPE, "DRAFTY", text("hello"))
        self.assertEqual(0, started["publishedVersion"])
        self.assertEqual("VERSION_DRAFT_CHANGED",
                         self.refused(versions.discard_draft, self.storage, ME, TYPE, "DRAFTY", "5").code)
        versions.discard_draft(self.storage, ME, TYPE, "DRAFTY", str(started["draft"]["rev"]))
        self.assertEqual(["DRAFTY"], self.stub.discards)

    def test_a_discard_that_names_no_draft_leaves_the_one_there_is(self):
        """What a window sends that knows of no draft, while another one has just started one (UA-876)."""
        self.assertIsNone(versions.discard_draft(self.storage, ME, TYPE, "ITEM-1")["draft"])
        self.stub.items["DRAFTY"] = {"version": 0, "text": "", "owner": ME}
        versions.start_draft(self.storage, ME, TYPE, "DRAFTY", text("hello"))
        self.typed(None, 0)
        for item in ("ITEM-1", "DRAFTY"):
            before = versions.draft(self.storage, ME, TYPE, item)
            for rev in (None, ""):
                e = self.refused(versions.discard_draft, self.storage, ME, TYPE, item, rev)
                self.assertEqual((409, "VERSION_DRAFT_CHANGED"), (e.status, e.code))
            self.assertEqual(before, versions.draft(self.storage, ME, TYPE, item))
        self.assertEqual([], self.stub.discards)

    def test_the_first_commit_of_a_new_item_is_created(self):
        self.stub.items["DRAFTY"] = {"version": 0, "text": "", "owner": ME}
        versions.start_draft(self.storage, ME, TYPE, "DRAFTY", text("hello"))
        self.assertEqual({"version": 1}, self.commit(self.rev("DRAFTY"), item="DRAFTY"))
        self.assertEqual("CREATED", versions.get_version(self.storage, ME, TYPE, "DRAFTY", 1)["reason"])

    # One draft open in two windows (UA-874): the first one stays open with the number of its last save while the second one
    # publishes or discards that draft and writes another.

    def restore(self, rev, version=3):
        return versions.restore(self.storage, ME, TYPE, "ITEM-1", {"version": version, "rev": rev})

    def discard(self, rev):
        return versions.discard_draft(self.storage, ME, TYPE, "ITEM-1", str(rev))

    def write(self, how, times):
        """A new draft, saved this many times: the number of its last save."""
        rev = None
        for n in range(times):
            rev = how(rev, n)["draft"]["rev"]
        return rev

    def typed(self, rev, n):
        return self.save(self.stub.items["ITEM-1"]["version"], rev, text(f"typed {n}"))

    def restored(self, rev, n):
        return self.restore(rev)

    def refused_all(self, stale):
        before = versions.draft(self.storage, ME, TYPE, "ITEM-1")
        published = before["publishedVersion"]
        for send in (lambda: self.typed(stale, 0), lambda: self.restore(stale, published), lambda: self.commit(stale),
                     lambda: self.discard(stale)):
            e = self.refused(send)
            self.assertEqual((409, "VERSION_DRAFT_CHANGED"), (e.status, e.code))
            self.assertEqual(before, versions.draft(self.storage, ME, TYPE, "ITEM-1"))

    def number_as_before(self, rev):
        """Gives the draft the number it had when a draft's saves were counted from 1."""
        row = versions.get_draft(self.storage, ME, TYPE, "ITEM-1")
        self.storage.put_item(ME, versions.TABLE, {**row, "rev": rev})

    def test_a_window_with_a_draft_that_is_gone_changes_nothing_of_the_next_one(self):
        self.save(3, None, text("v4 text"))
        self.commit(self.rev())
        for how in (self.typed, self.restored):
            for end in (self.commit, self.discard):
                with self.subTest(how=how.__name__, end=end.__name__):
                    stale = self.write(how, 3)
                    end(stale)
                    rev = None
                    for n in range(5):
                        rev = how(rev, 10 + n)["draft"]["rev"]
                        self.refused_all(stale)
                    self.discard(rev)

    def test_a_new_items_first_number_is_never_that_of_a_later_draft(self):
        self.stub.items["ITEM-1"] = {"version": 0, "text": "", "owner": ME}
        first = versions.start_draft(self.storage, ME, TYPE, "ITEM-1", text("hello"))["draft"]["rev"]
        self.commit(first)
        rev = None
        for n in range(3):
            rev = self.typed(rev, n)["draft"]["rev"]
            self.refused_all(first)

    def test_a_draft_from_before_the_numbers_were_drawn_goes_on_by_its_number(self):
        self.write(self.typed, 1)
        self.number_as_before(3)
        self.assertGreater(self.typed(3, 1)["draft"]["rev"], 3)
        self.number_as_before(1)
        self.assertEqual({"version": 4}, self.commit(1))
        self.write(self.typed, 1)
        self.number_as_before(2)
        self.assertIsNone(self.discard(2)["draft"])

    def test_every_save_has_a_number_of_its_own_that_the_page_reads_exactly(self):
        revs, rev = [], None
        for n in range(50):
            rev = self.typed(rev, n)["draft"]["rev"]
            revs.append(rev)
        self.assertEqual(50, len(set(revs)))
        self.assertTrue(all(2**32 <= r < 2**53 and int(float(r)) == r for r in revs))


if __name__ == "__main__":
    unittest.main()
