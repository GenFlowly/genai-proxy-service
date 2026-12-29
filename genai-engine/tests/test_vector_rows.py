"""What a stored row is called and how long its values are: one spelling for every writer of the shared
collections (encoding-library/tests/test_shared_collections.py has the same cases)."""
import unittest

from ports.cloud import vectors as cloud_vectors
from ports.cloud.vectors import chunk_number, record_for, row_id

LONGEST_KEYS = ("X", "part:X", "X_1", "é" * 128, "x" * 256, "x" * 255 + "y")


class RowIdTest(unittest.TestCase):
    def test_an_id_names_its_customer_item_and_chunk_as_the_library_spells_it(self):
        for customer, key, number, expected in (
            ("CU1", "MEM#1", 0, "215c283a10b3f2a7:MEM#1_0"),
            ("CU2", "MEM#1", 0, "d042568b67d356c7:MEM#1_0"),
            ("CU1", "part:PRT-1", 12, "215c283a10b3f2a7:part:PRT-1_12"),
            ("CU1", "k" * 237, 0, "215c283a10b3f2a7:" + "k" * 237 + "_0"),
            ("CU1", "k" * 238, 1, "215c283a10b3f2a7:d7dc465296c6a89ee84b91d4bafe65eb_1"),
        ):
            with self.subTest(customer=customer, key=key[:12], number=number):
                self.assertEqual(row_id(customer, key, number), expected)

    def test_no_two_customers_items_or_chunks_share_an_id_and_the_longest_fits(self):
        ids = [row_id(customer, key, n) for customer in ("CU1", "CU2") for n in (0, 1, 10, 9999) for key in LONGEST_KEYS]
        self.assertEqual(len(set(ids)), len(ids))
        self.assertLessEqual(max(len(i.encode()) for i in ids), 256)

    def test_a_stored_id_of_any_form_gives_its_chunks_number(self):
        for key in LONGEST_KEYS + ("MEM#7", "a#1_2", "line\nbreak"):
            for stored_id, number in ((row_id("CU1", key, 12), 12), (row_id("CU1", f"part:{key}", 3), 3), (f"{key}_4", 4), (f"{key}#5", 5),
                                      (f"message:{key}#60", 60), (f"part:{key}_7", 7), (key, 0)):
                with self.subTest(key=key[:12], stored_id=stored_id[:30]):
                    self.assertEqual(chunk_number(stored_id, key), number)


class RecordTest(unittest.TestCase):
    def test_a_row_is_named_by_its_customer_whatever_the_mac_calls_it(self):
        for kind, key in (("conversation", "X"), ("memory", "X"), ("instructions", "X"), ("parts", "part:X")):
            rows = {customer: record_for(kind, {"id": "message:X#2", "item_id": "X", "chunk": 2, "vector": [1.0]}, customer)["id"]
                    for customer in ("CU1", "CU2")}
            with self.subTest(kind=kind):
                self.assertEqual(rows, {customer: row_id(customer, key, 2) for customer in ("CU1", "CU2")})

    def test_a_value_is_cut_to_what_its_field_holds_in_bytes(self):
        long = "é" * 70_000
        record = record_for("instructions", {"item_id": "X", "chunk": 0, "vector": [1.0], "text": long,
                                             "metadata": {"title": long, "client": long, "category": long, "createdAt": long}}, "CU1")
        self.assertEqual({name: len(record[name].encode()) for name in ("note_value", "title", "client", "category", "created_at")},
                         {"note_value": cloud_vectors.MAX_TEXT_BYTES - 1, "title": 512, "client": 100, "category": 256, "created_at": 64})
        self.assertEqual(set("".join(record[name] for name in ("note_value", "title", "client", "category", "created_at"))), {"é"})


if __name__ == "__main__":
    unittest.main()
