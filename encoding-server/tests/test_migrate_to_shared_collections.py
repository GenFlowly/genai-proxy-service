"""The rows of a customer's own collections go into the shared ones under the ids the write path gives them."""
import unittest

from encoding_library.utils.vector_db import row_id

from scripts.migrate_to_shared_collections import transform_rows


class TransformRowsTest(unittest.TestCase):
    def test_a_row_is_named_by_its_customer(self):
        for customer in ("CU1", "CU2"):
            for type_token in ("notes", "memory", "conversation", "instructions"):
                with self.subTest(customer=customer, type_token=type_token):
                    rows = transform_rows([{"id": "K_1_12", "note_value": "v"}, {"id": "K"}], customer, type_token)
                    self.assertEqual([(r["id"], r["customer_id"]) for r in rows], [(row_id(customer, "K_1", 12), customer), ("K", customer)])

    def test_an_emails_row_keeps_the_form_of_its_own(self):
        rows = transform_rows([{"id": "mid_3"}, {"id": "CU1:mid_4"}], "CU1", "email")
        self.assertEqual([r["id"] for r in rows], ["CU1:mid_3", "CU1:mid_4"])


if __name__ == "__main__":
    unittest.main()
