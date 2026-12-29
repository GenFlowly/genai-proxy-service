"""The Mac's push is cut by the row, not by the item: an item's chunks come in
several calls, in either order, and a call without an answer comes again. The
cloud ends with the whole item and with nothing of its earlier text. The same
with the Mac's own push code: hosts/mac/tests/test_sync_vectors.py."""
import itertools
import unittest

from encoding_library.utils.vector_db import TenantGuardedClient
from ports.cloud.vectors import row_id
from tests.test_vectors_routes import CUSTOMER, _Routes, row

CHATS, INSTRUCTIONS, PARTS = "conversation_voyage_4_large", "instructions_voyage_4_large", "parts_voyage_4_large"
MEMORIES = "memory_voyage_4_large"
OTHER = "cust-2"


def pushed(kind: str, item: str, numbers, text: str, chunks: int = None, **meta) -> list[dict]:
    """Chunks as the Mac names them; `chunks` is how many the text has, where the Mac says so."""
    data_type = {"message": "conversation", "memory": "memory", "instruction": "instructions", "part": "parts"}[kind]
    more = {} if chunks is None else {"chunks": chunks}
    return [{**row(f"{kind}:{item}#{n}", item, data_type, f"{text} {n}", **meta), **more} for n in numbers]


def named(kind: str, item: str, n: int, customer: str = CUSTOMER) -> str:
    """The stored row of a chunk."""
    return row_id(customer, f"part:{item}" if kind == "part" else item, n)


def in_calls(chunks: list[dict]) -> list[list[list[dict]]]:
    """The ways a text's chunks can come: in one call or two, in either order, a call twice."""
    ways = [[chunks], [chunks, chunks]]
    for cut in range(1, len(chunks)):
        begin, end = chunks[:cut], chunks[cut:]
        ways += [[begin, end], [end, begin], [begin, begin, end], [end, end, begin], [end, begin, end], [begin, end, begin]]
    return ways


class SplitPushTest(_Routes):
    def push(self, *calls, customer=CUSTOMER):
        for rows in calls:
            response = self.upsert(rows, customer=customer)
            self.assertEqual(response.status_code, 200, response.text)

    def texts(self, collection: str, customer: str = CUSTOMER) -> dict[str, str]:
        rows = self.milvus.collections[collection]["rows"].values()
        return {r["id"]: r["note_value"] for r in rows if r["customer_id"] == customer}

    def stored(self, collection: str, *rows: dict) -> None:
        """Rows that are there already, under the customer unless they name another."""
        if collection not in self.milvus.collections:
            self.milvus.collections[collection] = {"description": None, "rows": {}, "fields": []}
        self.milvus.collections[collection]["rows"].update({r["id"]: {"customer_id": CUSTOMER, **r} for r in rows})

    def fresh(self) -> None:
        self.milvus.collections.clear()

    def test_an_item_cut_over_two_calls_is_stored_whole_in_either_order_and_when_a_call_comes_again(self):
        for kind, collection, meta in (("message", CHATS, {"parent": "C1"}), ("instruction", INSTRUCTIONS, {"version": 2}),
                                       ("part", INSTRUCTIONS, {"version": 2})):
            for cut in (1, 2):
                begin, end = (pushed(kind, "X", numbers, "new", **meta) for numbers in (range(cut), range(cut, 3)))
                for order in ([begin, end], [end, begin], [begin, begin, end], [end, end, begin], [begin, end, begin],
                              [end, begin, begin], [end, begin, end], [begin, end, begin, end], [end, begin, end, begin]):
                    with self.subTest(kind=kind, cut=cut, order=["begin" if c is begin else "end" for c in order]):
                        self.fresh()
                        self.push(*order)
                        self.assertEqual(self.texts(collection), {named(kind, "X", n): f"new {n}" for n in range(3)})

    def test_the_earlier_text_stays_until_the_first_chunk_comes_and_then_all_of_it_goes(self):
        earlier = {
            "the pipeline's": [{"id": f"X_{n}", "instruction_key": "X", "version": 1, "note_value": f"old {n}"} for n in range(5)],
            "a re-embed's": [{"id": f"X#{n}", "instruction_key": "X", "version": 2, "note_value": f"old {n}"} for n in range(5)],
            "an earlier push's": [{"id": f"instruction:X#{n}", "instruction_key": "X", "version": 1, "note_value": f"old {n}"}
                                  for n in range(5)],
        }
        for whose, rows in earlier.items():
            with self.subTest(whose=whose):
                self.fresh()
                self.stored(INSTRUCTIONS, *rows)
                self.push(pushed("instruction", "X", [2], "new", version=2))
                kept = {r["id"]: r["note_value"] for r in rows}
                self.assertEqual(self.texts(INSTRUCTIONS), {**kept, named("instruction", "X", 2): "new 2"})
                self.push(pushed("instruction", "X", [0, 1], "new", version=2))
                self.assertEqual(self.texts(INSTRUCTIONS), {named("instruction", "X", n): f"new {n}" for n in range(3)})

    def test_a_part_goes_from_its_earlier_collection_only_when_its_first_chunk_comes(self):
        self.stored(PARTS, *({"id": f"{part}_{n}", "part_key": part, "note_value": f"old {n}"} for part in ("P", "Q") for n in range(2)))
        self.push(pushed("part", "P", [1], "new", version=2) + pushed("part", "Q", [0, 1], "new", version=2))
        self.assertEqual(self.texts(PARTS), {"P_0": "old 0", "P_1": "old 1"})
        self.push(pushed("part", "P", [0], "new", version=2))
        self.assertEqual(self.texts(PARTS), {})
        self.assertEqual(self.texts(INSTRUCTIONS), {named("part", part, n): f"new {n}" for part in ("P", "Q") for n in range(2)})

    def test_the_next_text_replaces_the_stored_one_whatever_number_the_mac_gives_it(self):
        """After offline edits the Mac's number can be above the server's, and its next one lower or the same."""
        whole, cut = [range(5)], [[0], range(1, 5)]
        for stored_as, stored_by, comes_as in ((1, whole, 2), (1, cut, 2), (4, whole, 3), (4, cut, 3), (3, whole, 3)):
            for calls in ([[0, 1]], [[1], [0]], [[1], [1], [0]], [[0], [1]]):
                with self.subTest(stored_as=stored_as, stored_by=stored_by, comes_as=comes_as, calls=calls):
                    self.fresh()
                    self.push(*(pushed("part", "P", numbers, "old", version=stored_as) for numbers in stored_by))
                    self.push(*(pushed("part", "P", numbers, "new", version=comes_as) for numbers in calls))
                    self.assertEqual(self.texts(INSTRUCTIONS), {named("part", "P", n): f"new {n}" for n in range(2)})

    # Kinds whose texts nothing but the text itself tells apart: no version, or the same one.
    UNNUMBERED = (("message", CHATS, {"parent": "C1"}), ("memory", MEMORIES, {}), ("instruction", INSTRUCTIONS, {"version": 3}),
                  ("part", INSTRUCTIONS, {"version": 3}))

    def follows(self, before: list[list[int]], after: str, chunks: int = None) -> None:
        """A text of five chunks, "old", that came in the calls `before`, and then one whose chunks begin
        as `after` says: "o" is the old text's chunk, "n" another."""
        for kind, collection, meta in self.UNNUMBERED:
            rows = [pushed(kind, "X", [n], "old" if mark == "o" else "new", chunks, **meta)[0] for n, mark in enumerate(after)]
            for way in in_calls(rows):
                with self.subTest(kind=kind, before=before, after=after, way=[[r["chunk"] for r in call] for call in way]):
                    self.fresh()
                    self.push(*(pushed(kind, "X", numbers, "old", **meta) for numbers in before), *way)
                    self.assertEqual(self.texts(collection), {named(kind, "X", r["chunk"]): r["text"] for r in rows})

    def test_a_shorter_text_leaves_nothing_of_the_longer_one_however_much_of_it_is_the_same(self):
        for after in ("o", "n", "oo", "on", "no", "nn", "oon"):
            self.follows([[0, 1, 2, 3, 4]], after)

    def test_nor_of_one_that_came_in_two_calls_or_not_to_its_end_when_it_reaches_into_what_came_last(self):
        for before in ([[0], [1, 2, 3, 4]], [[1, 2, 3, 4], [0]], [[1, 2, 3, 4]]):
            for after in ("nn", "on"):
                self.follows(before, after)

    def test_nor_of_any_when_the_mac_says_how_many_chunks_the_text_has(self):
        for before in ([[0], [1, 2, 3, 4]], [[1, 2, 3, 4], [0]], [[0, 1, 2], [3, 4]]):
            for after in ("o", "n", "oo", "no"):
                self.follows(before, after, chunks=len(after))

    def test_rows_pushed_under_the_names_of_before_are_replaced_chunk_by_chunk(self):
        for kind, collection, meta in self.UNNUMBERED:
            for after, numbers in (("old", [1]), ("old", [0, 1]), ("new", [2, 1]), ("new", [0])):
                with self.subTest(kind=kind, after=after, numbers=numbers):
                    self.fresh()
                    self.push(pushed(kind, "X", range(3), "old", **meta))
                    rows = self.milvus.collections[collection]["rows"]
                    earlier = [{**r, "id": f"{kind}:X#{n}"} for n, r in enumerate(rows.values())]
                    rows.clear()
                    rows.update({r["id"]: r for r in earlier})
                    self.push(pushed(kind, "X", numbers, after, **meta))
                    kept = {f"{kind}:X#{n}": f"old {n}" for n in range(3) if after == "old" and n not in numbers and 0 not in numbers}
                    self.assertEqual(self.texts(collection), {**kept, **{named(kind, "X", n): f"{after} {n}" for n in numbers}})

    def test_a_number_of_chunks_that_cannot_be_removes_nothing(self):
        self.push(pushed("message", "X", range(3), "old", parent="C1"))
        for wrong in (0, -1, 1, 1.5, "1", True, [1]):
            with self.subTest(chunks=wrong):
                self.push(pushed("message", "X", [1], "old", chunks=wrong, parent="C1"))
                self.assertEqual(self.texts(CHATS), {named("message", "X", n): f"old {n}" for n in range(3)})

    def test_a_text_that_follows_another_at_once_leaves_nothing_of_it(self):
        self.milvus.lagging = True
        self.push(pushed("part", "P", range(5), "old", version=1), pushed("part", "P", [0, 1], "new", version=2))
        self.assertEqual(self.texts(INSTRUCTIONS), {named("part", "P", n): f"new {n}" for n in range(2)})

    def test_a_push_replaces_nothing_of_another_customer_or_of_the_other_kind(self):
        theirs = {"id": "instruction:X#0", "customer_id": OTHER, "instruction_key": "X", "version": 1, "note_value": "theirs"}
        parts = [{"id": f"part:X#{n}", "instruction_key": "", "part_key": "X", "version": 1, "note_value": f"a part {n}"} for n in range(2)]
        for order in itertools.permutations(([0], [1])):
            with self.subTest(order=order):
                self.fresh()
                self.stored(INSTRUCTIONS, theirs, *parts)
                self.push(*(pushed("instruction", "X", numbers, "new", version=2) for numbers in order))
                self.assertEqual(self.texts(INSTRUCTIONS, OTHER), {"instruction:X#0": "theirs"})
                self.assertEqual(self.texts(INSTRUCTIONS), {"part:X#0": "a part 0", "part:X#1": "a part 1",
                                                            **{named("instruction", "X", n): f"new {n}" for n in range(2)}})

    def test_a_platform_cluster_takes_every_call_with_its_longest_ids(self):
        """The tenant guard refuses a filter that isn't the customer's own or is too long."""
        guarded = TenantGuardedClient(self.milvus, CUSTOMER, "cluster-1")
        self.vectors._client_for = lambda customer_id: guarded
        items = [f"{n:03d}".ljust(240, "x") for n in range(100)]
        self.push(*([r for item in items for r in pushed("part", item, numbers, "old", version=1)] for numbers in ([0, 1], [2, 3])),
                  *([r for item in items for r in pushed("part", item, [n], "new", version=2)] for n in (1, 0)))
        self.assertEqual(sorted(self.texts(INSTRUCTIONS).values()), ["new 0"] * 100 + ["new 1"] * 100)


if __name__ == "__main__":
    unittest.main()
