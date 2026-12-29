"""The rows of a customer's own collections go into the shared ones under the ids the write path gives them, and
nothing is read or changed before the person names the cluster."""
import contextlib
import io
import os
import tempfile
import unittest
from unittest import mock

from encoding_library.utils.vector_db import row_id

from scripts import migrate_to_shared_collections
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


class ConfirmationTest(unittest.TestCase):
    def run_script(self, *arguments, endpoint="https://in01-abc.example.com:19530"):
        """(why it ended or None, the client it was given, what it wrote)"""
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.dict(os.environ, {"ZILLIZ_ENDPOINT": endpoint, "ZILLIZ_TOKEN": "unused"}), \
                mock.patch.object(migrate_to_shared_collections, "get_client") as get_client, \
                contextlib.redirect_stdout(io.StringIO()), \
                mock.patch("sys.argv", ["migrate", "--backup-dir", os.path.join(folder, "backups"), *arguments]):
            get_client.return_value.list_collections.return_value = []
            try:
                migrate_to_shared_collections.main()
                ended = None
            except SystemExit as stopped:
                ended = stopped.code
            return ended, get_client, os.listdir(folder)

    def test_without_the_clusters_name_nothing_is_read_or_written(self):
        for named in ((), ("--confirm-cluster", ""), ("--confirm-cluster", "yes"), ("--confirm-cluster", "in01-other.example.com")):
            for wanted in ((), ("--dry-run",), ("--drop",), ("--drop-first",), ("--force",)):
                with self.subTest(named=named, wanted=wanted):
                    ended, get_client, written = self.run_script(*named, *wanted)
                    self.assertIn("--confirm-cluster", ended)
                    get_client.assert_not_called()
                    self.assertEqual(written, [])

    def test_with_the_clusters_name_it_runs(self):
        for endpoint in ("https://in01-abc.example.com:19530", "https://in01-abc.example.com/", "in01-abc.example.com:443"):
            with self.subTest(endpoint=endpoint):
                ended, get_client, _ = self.run_script("--confirm-cluster", "in01-abc.example.com", endpoint=endpoint)
                self.assertIsNone(ended)
                get_client.assert_called_once()


if __name__ == "__main__":
    unittest.main()
