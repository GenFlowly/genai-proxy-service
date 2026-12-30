"""The shared collections of a cluster (encoding_library.utils.vector_db): which kind of item a collection holds
by its name, and the filter that keeps a call to one customer's rows."""
import unittest

from encoding_library.utils.vector_db import KNOWN_TYPE_TOKENS, collection_data_type, customer_filter, escape_filter_value


class CollectionDataTypeTests(unittest.TestCase):
    def test_shared_names_resolve_to_their_type(self):
        for token in KNOWN_TYPE_TOKENS:
            self.assertEqual(collection_data_type(f"{token}_voyage_4_large"), token)

    def test_legacy_and_unknown_names_resolve_to_none(self):
        self.assertIsNone(collection_data_type("CU92726CAF17F6_notes_voyage_4_large"))
        self.assertIsNone(collection_data_type("CU92726CAF17F6"))
        self.assertIsNone(collection_data_type("memorybank_x"))


class CustomerFilterTests(unittest.TestCase):
    def test_bare_filter(self):
        self.assertEqual(customer_filter("cust-1"), 'customer_id == "cust-1"')

    def test_extra_expression_is_anded_in_parens(self):
        self.assertEqual(
            customer_filter("cust-1", 'note_key == "k"'),
            'customer_id == "cust-1" and (note_key == "k")',
        )

    def test_customer_id_is_escaped(self):
        self.assertEqual(
            customer_filter('c"1\\x'), 'customer_id == "c\\"1\\\\x"'
        )

    def test_escape_filter_value(self):
        self.assertEqual(escape_filter_value('a"b\\c'), 'a\\"b\\\\c')


if __name__ == "__main__":
    unittest.main()
