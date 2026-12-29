"""What every RecordStore answers, whatever keeps the items.

A subclass is a unittest.TestCase that also provides:

* make(): the store under test, called once a test.
* seed(partition, kind, key, *, text, title, parent, revision, scope): puts an
  item the store would index, or a later revision of it. `kind` is ITEM (no
  parent, no scope), CHILD (under `parent`, in `scope`: SCOPE or OTHER_SCOPE)
  or OWNED (no parent, no scope, its text is its title). The document's text
  holds `text`.
* hide(partition, kind, key, parent): the item is still there, not to be shown.
* remove(partition, kind, key, parent): the item is gone.
"""
import uuid

from conformance.named import OverAnAdapter
from encoding_library.core.records import ParentUnknown
from encoding_library.core.types import MATCH_BOTH, MATCH_KEYWORD, MATCH_SEMANTIC, ChunkRef, Hit

ITEM = "instruction"
CHILD = "conversation"
# Two customers can have a row of this kind under one id; an instruction's or a part's id is one maker's.
OWNED = "memory"
SCOPE, OTHER_SCOPE = "chat", "build"
CREATED = "2026-12-20T10:00:00Z"


def hit(partition, kind, key, *, n=0, text="a matching chunk", parent=None, **fields) -> Hit:
    fields = {"cosine": 0.8, "vector_rank": 1, "created_at": CREATED, **fields}
    return Hit(ChunkRef(partition, kind, key, n), text=text, parent=parent, **fields)


class RecordStoreConformance(OverAnAdapter):
    # Whether the store has kinds it does not serve.
    SERVES_EVERY_KIND = False
    # Whether it finds a child under another parent than the one it was given.
    LOOKS_ELSEWHERE = True

    def make(self):
        raise NotImplementedError

    def made(self):
        return self.store

    def seed(self, partition, kind, key, *, text, title=None, parent=None, revision=1, scope=SCOPE):
        raise NotImplementedError

    def hide(self, partition, kind, key, parent=None):
        raise NotImplementedError

    def remove(self, partition, kind, key, parent=None):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.run_id = uuid.uuid4().hex[:8]
        self.me, self.other = f"CU-me-{self.run_id}", f"CU-other-{self.run_id}"
        self.store = self.make()

    def _name(self, name: str) -> str:
        return f"{name}-{self.run_id}"

    def item(self, name, partition=None, **fields) -> str:
        key = self._name(name)
        self.seed(partition or self.me, ITEM, key, **{"text": f"the text of {name}", "title": name.title(), **fields})
        return key

    def child(self, name, partition=None, **fields) -> tuple[str, str]:
        """(key, parent)"""
        key, parent = self._name(name), self._name(f"parent-of-{name}")
        self.seed(partition or self.me, CHILD, key, parent=parent,
                  **{"text": f"the long enough text of {name}", "title": name.title(), **fields})
        return key, parent

    # --- load and exists -------------------------------------------------------
    def test_load_gives_the_item_as_a_document(self):
        key = self.item("one", text="blood pressure log")
        doc = self.store.load(self.me, ITEM, key)
        self.assertEqual((doc.partition, doc.kind, doc.key, doc.parent), (self.me, ITEM, key, None))
        self.assertIn("blood pressure log", doc.text)
        self.assertIsInstance(doc.version, int)
        self.assertTrue(doc.created_at.endswith("Z"))
        self.assertEqual(self.store.load(self.me, ITEM, key), doc)
        key, parent = self.child("two", text="blood pressure was measured twice")
        doc = self.store.load(self.me, CHILD, key, parent=parent)
        self.assertEqual((doc.partition, doc.kind, doc.key, doc.parent), (self.me, CHILD, key, parent))
        self.assertIn("blood pressure was measured twice", doc.text)

    def test_what_is_not_there_is_none_and_does_not_exist(self):
        key, (child, parent) = self.item("one"), self.child("two")
        for kind, wanted, given in ((ITEM, self._name("absent"), None), (CHILD, self._name("absent"), parent),
                                    (CHILD, key, parent), (ITEM, child, None), (ITEM, "", None)):
            with self.subTest(kind=kind, wanted=wanted):
                self.assertIsNone(self.store.load(self.me, kind, wanted, parent=given))
                self.assertFalse(self.store.exists(self.me, kind, wanted, parent=given))

    def test_an_item_of_a_kind_the_store_does_not_serve_is_never_said_to_be_gone(self):
        for version, parent in ((None, None), (3, None), (None, self._name("parent"))):
            with self.subTest(version=version, parent=parent):
                self.assertIsNone(self.store.load(self.me, "no-such-kind", self.item("one"), parent=parent))
                self.assertEqual(self.store.exists(self.me, "no-such-kind", self._name("one"), version, parent=parent),
                                 not self.SERVES_EVERY_KIND)

    def test_a_later_revision_has_a_greater_version_and_the_earlier_no_longer_exists(self):
        key, (child, parent) = self.item("one"), self.child("two")
        for kind, wanted, given in ((ITEM, key, None), (CHILD, child, parent)):
            with self.subTest(kind=kind):
                first = self.store.load(self.me, kind, wanted, parent=given)
                self.assertTrue(self.store.exists(self.me, kind, wanted, first.version, parent=given))
                self.seed(self.me, kind, wanted, text="the text as it was rewritten", parent=given, revision=2)
                second = self.store.load(self.me, kind, wanted, parent=given)
                self.assertGreater(second.version, first.version)
                self.assertIn("as it was rewritten", second.text)
                self.assertTrue(self.store.exists(self.me, kind, wanted, second.version, parent=given))
                self.assertTrue(self.store.exists(self.me, kind, wanted, parent=given))
                self.assertFalse(self.store.exists(self.me, kind, wanted, first.version, parent=given))

    def test_a_wrong_parent_loads_nothing_and_the_item_is_there_all_the_same(self):
        key, (child, parent) = self.item("one"), self.child("two")
        _, elsewhere = self.child("three")
        for kind, wanted, given in ((ITEM, key, parent), (ITEM, key, ""), (CHILD, child, elsewhere),
                                    (CHILD, child, self._name("absent")), (CHILD, child, "")):
            with self.subTest(kind=kind, given=given):
                self.assertIsNone(self.store.load(self.me, kind, wanted, parent=given))
                if kind == ITEM or self.LOOKS_ELSEWHERE:
                    self.assertTrue(self.store.exists(self.me, kind, wanted, parent=given))
        self.remove(self.me, ITEM, key)
        self.remove(self.me, CHILD, child, parent)
        for kind, wanted, given in ((ITEM, key, parent), (CHILD, child, elsewhere)):
            with self.subTest(kind=kind, removed=True):
                self.assertFalse(self.store.exists(self.me, kind, wanted, parent=given))

    def test_an_item_asked_for_without_its_parent_is_found_or_an_error_never_missing(self):
        key, parent = self.child("one")
        for ask in (self.store.load, self.store.exists):
            with self.subTest(ask=ask.__name__):
                try:
                    found = ask(self.me, CHILD, key)
                except ParentUnknown:
                    continue
                self.assertTrue(found)

    def test_a_removed_item_is_gone_everywhere(self):
        key, (child, parent) = self.item("one"), self.child("two")
        for kind, wanted, given in ((ITEM, key, None), (CHILD, child, parent)):
            with self.subTest(kind=kind):
                self.assertTrue(self.store.exists(self.me, kind, wanted, parent=given))
                self.remove(self.me, kind, wanted, given)
                self.assertIsNone(self.store.load(self.me, kind, wanted, parent=given))
                self.assertFalse(self.store.exists(self.me, kind, wanted, parent=given))
                self.assertEqual(self.store.hydrate([self.me], [hit(self.me, kind, wanted, parent=given)]), [])

    # --- hydrate ---------------------------------------------------------------
    def test_hits_become_results_in_their_order_with_titles(self):
        first, second = self.item("first"), self.item("second")
        child, parent = self.child("third")
        hits = [hit(self.me, ITEM, second, text="chunk b", cosine=0.4), hit(self.me, CHILD, child, parent=parent),
                hit(self.me, ITEM, first, text="chunk a", cosine=None, vector_rank=None, keyword_rank=1),
                hit(self.me, ITEM, second, n=3, text="chunk c", cosine=0.3, keyword_rank=2)]
        items = self.store.hydrate([self.me], hits)
        self.assertEqual([(i.partition, i.kind, i.key, i.title) for i in items],
                         [(self.me, ITEM, second, "Second"), (self.me, CHILD, child, "Third"),
                          (self.me, ITEM, first, "First"), (self.me, ITEM, second, "Second")])
        self.assertEqual([i.snippet for i in items], ["chunk b", "a matching chunk", "chunk a", "chunk c"])
        self.assertEqual([(i.score, i.match) for i in items],
                         [(0.4, MATCH_SEMANTIC), (0.8, MATCH_SEMANTIC), (None, MATCH_KEYWORD), (0.3, MATCH_BOTH)])
        self.assertEqual({i.created_at for i in items}, {CREATED})

    def test_a_hits_meta_reaches_its_result(self):
        key = self.item("one")
        (item,) = self.store.hydrate([self.me], [hit(self.me, ITEM, key, meta={"sourceRef": "7"})])
        self.assertEqual(item.meta["sourceRef"], "7")

    def test_a_result_is_titled_as_the_item_is_now(self):
        key, (child, parent) = self.item("one", title="Now"), self.child("two", title="Now")
        items = self.store.hydrate([self.me], [hit(self.me, ITEM, key, meta={"title": "As indexed"}),
                                               hit(self.me, CHILD, child, parent=parent, meta={"title": "As indexed"})])
        self.assertEqual([i.title for i in items], ["Now", "Now"])

    def test_an_untitled_item_has_no_title(self):
        key, parent = self.child("one", title=None)
        (item,) = self.store.hydrate([self.me], [hit(self.me, CHILD, key, parent=parent)])
        self.assertIsNone(item.title)

    def test_hidden_and_missing_items_are_dropped_and_the_rest_keep_their_order(self):
        kept, hidden, last = self.item("kept"), self.item("hidden"), self.item("last")
        child, parent = self.child("archived")
        self.hide(self.me, ITEM, hidden)
        self.hide(self.me, CHILD, child, parent)
        items = self.store.hydrate([self.me], [
            hit(self.me, ITEM, hidden), hit(self.me, ITEM, last), hit(self.me, CHILD, child, parent=parent),
            hit(self.me, ITEM, self._name("absent")), hit(self.me, ITEM, kept)])
        self.assertEqual([i.key for i in items], [last, kept])

    def test_a_result_is_in_the_scope_its_record_is_in_now(self):
        key, (child, parent) = self.item("one"), self.child("two", scope=OTHER_SCOPE)
        chat, chat_parent = self.child("three")
        # As a vector store that records no scope and gives no text answers them.
        hits = [hit(self.me, ITEM, key, text=""), hit(self.me, CHILD, child, parent=parent, text=""),
                hit(self.me, CHILD, chat, parent=chat_parent, text="")]
        self.assertEqual([(i.key, i.scope) for i in self.store.hydrate([self.me], hits)],
                         [(key, None), (child, OTHER_SCOPE), (chat, SCOPE)])
        self.seed(self.me, CHILD, child, text="the long enough text of two", parent=parent, revision=2, scope=SCOPE)
        self.assertEqual([i.scope for i in self.store.hydrate([self.me], hits)], [None, SCOPE, SCOPE])

    def test_nothing_in_nothing_out(self):
        key = self.item("one")
        self.assertEqual(self.store.hydrate([self.me], []), [])
        self.assertEqual(self.store.hydrate([], [hit(self.me, ITEM, key)]), [])

    # --- partitions ------------------------------------------------------------
    def test_another_partitions_item_is_never_answered(self):
        mine, theirs = self.item("mine"), self.item("theirs", self.other)
        child, parent = self.child("reply", self.other)
        for kind, wanted, given in ((ITEM, theirs, None), (CHILD, child, parent)):
            with self.subTest(kind=kind):
                self.assertIsNone(self.store.load(self.me, kind, wanted, parent=given))
                self.assertFalse(self.store.exists(self.me, kind, wanted, parent=given))
                self.assertTrue(self.store.exists(self.other, kind, wanted, parent=given))
                as_mine, as_theirs = hit(self.me, kind, wanted, parent=given), hit(self.other, kind, wanted, parent=given)
                items = self.store.hydrate([self.me], [as_mine, as_theirs, hit(self.me, ITEM, mine)])
                self.assertEqual([i.key for i in items], [mine])
                self.assertEqual([i.key for i in self.store.hydrate([self.me, self.other], [as_mine, as_theirs])], [wanted])

    def test_one_key_in_two_partitions_is_two_items(self):
        key = f"MEM#{self._name('same')}"
        for partition, text in ((self.me, "what I wrote"), (self.other, "what they wrote")):
            self.seed(partition, OWNED, key, text=text, title=text)
        self.assertIn("what I wrote", self.store.load(self.me, OWNED, key).text)
        self.assertIn("what they wrote", self.store.load(self.other, OWNED, key).text)
        items = self.store.hydrate([self.me, self.other], [hit(self.other, OWNED, key), hit(self.me, OWNED, key)])
        self.assertEqual([(i.partition, i.title) for i in items], [(self.other, "what they wrote"), (self.me, "what I wrote")])
        self.remove(self.me, OWNED, key)
        self.assertIsNone(self.store.load(self.me, OWNED, key))
        self.assertIsNotNone(self.store.load(self.other, OWNED, key))
